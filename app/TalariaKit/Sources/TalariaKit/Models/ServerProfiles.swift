import Foundation

public struct ReasoningStatusResponse: Decodable, Equatable, Sendable {
    let ok: Bool?
    let showReasoning: Bool?
    let reasoningEffort: String?
    let effort: String?
    /// The levels a picker lists, from `GET /api/reasoning` (`effort_options`, TAL-2529): the model's
    /// own, then a saved effort it does not list. `nil` on older servers — callers fall back to the
    /// static effort list (issue #18).
    let effortOptions: [String]?
    /// `supports_reasoning_effort` — `false` means the resolved model has no
    /// effort control at all (hide the picker). `nil` on older servers.
    public let supportsReasoningEffort: Bool?
    public let supportsThinkingToggle: Bool?
    /// Only true when chat effort writes enforce session scope before profile writes.
    public let supportsSessionScope: Bool?
    let error: String?
    let auxiliaryReasoning: AuxiliaryReasoning?

    public var effectiveEffort: String? {
        reasoningEffort ?? effort
    }
}

public struct PersonalitiesResponse: Decodable, Equatable, Sendable {
    public let personalities: [PersonalitySummary]?
    /// TAL-2500: the server's `/personality` argument completions, the clear keyword first.
    public let autocompleteNames: [String]?
}

public struct PersonalitySummary: Decodable, Equatable, Hashable, Identifiable, Sendable {
    private let fallbackIdentity = DecodedIdentityToken()
    public var id: String { name ?? fallbackIdentity.value }

    public let name: String?
    public let description: String?

    private enum CodingKeys: String, CodingKey {
        case name, description
    }
}

public struct PersonalitySetResponse: Decodable, Equatable, Sendable {
    let ok: Bool?
    public let personality: String?
    let prompt: String?
    public let error: String?
}

public struct ProfilesResponse: Decodable, Equatable, Sendable {
    public internal(set) var profiles: [ProfileSummary]?
    public internal(set) var active: String?
    public let singleProfileMode: Bool?
    public let inheritCredentialsAvailable: Bool?

    public init(profiles: [ProfileSummary]?, active: String?, singleProfileMode: Bool? = nil, inheritCredentialsAvailable: Bool? = nil) {
        self.profiles = profiles
        self.active = active
        self.singleProfileMode = singleProfileMode
        self.inheritCredentialsAvailable = inheritCredentialsAvailable
    }
}

public struct ProfileMutationResponse: Decodable, Equatable, Sendable {
    public let ok: Bool?
    public let profile: ProfileSummary?
    public let error: String?
    public let warnings: [String]?
    public let inherited: [String]?
}

/// Mirrors the upstream profile-name rule (`^[a-z0-9][a-z0-9_-]{0,63}$`) so the
/// create form can validate before hitting the server.
public enum ProfileNameRules {
    public static let displayNameLimit = 80
    public static let descriptionLimit = 280

    /// Profile metadata limits count code points, matching the server and sidecar.
    public static func boundedIdentityText(_ value: String, limit: Int) -> String {
        String(String.UnicodeScalarView(value.unicodeScalars.prefix(limit)))
    }

    public static func isValid(_ name: String) -> Bool {
        guard let first = name.first, name.count <= 64 else { return false }
        guard isLowercaseAlphanumeric(first) else { return false }
        return name.allSatisfy { isLowercaseAlphanumeric($0) || $0 == "-" || $0 == "_" }
    }

    private static func isLowercaseAlphanumeric(_ character: Character) -> Bool {
        ("a"..."z").contains(character) || ("0"..."9").contains(character)
    }

    /// Mirrors the upstream base-URL rule for profile creation: when provided,
    /// the value must start with `http://` or `https://` (server 400s otherwise).
    public static func isValidBaseURL(_ value: String) -> Bool {
        value.hasPrefix("http://") || value.hasPrefix("https://")
    }
}

public struct ProfileSwitchResponse: Decodable, Equatable, Sendable {
    public let profiles: [ProfileSummary]?
    public let active: String?
    public let defaultModel: String?
    public let defaultWorkspace: String?
    public let error: String?

    public static var botChatUnavailableMessage: String {
        String(localized: "Bot Chat is no longer available for this profile.")
    }

    func profilesKeepingModelLabels(from previous: [ProfileSummary]?) -> [ProfileSummary]? {
        profiles?.map { profile in
            guard let name = profile.name, let prior = previous?.first(where: { $0.name == name }) else { return profile }
            return profile.keepingModelLabels(from: prior)
        } ?? previous
    }

    /// The switch reply owns the current tip. A list fetched before or after it can carry a different tip.
    public func botChatTip(for profileName: String) -> String? {
        guard (active ?? profileName) == profileName,
              let tip = profiles?.first(where: { $0.name == profileName })?.canonicalSession?.tipSessionId,
              !tip.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        return tip
    }
}

public struct ProfileSummary: Decodable, Equatable, Hashable, Identifiable, Sendable {
    private let fallbackIdentity = DecodedIdentityToken()
    public var id: String { name ?? path ?? fallbackIdentity.value }

    public let name: String?
    public let path: String?
    public let isDefault: Bool?
    public let isActive: Bool?
    let gatewayRunning: Bool?
    public let model: String?
    public let provider: String?
    public private(set) var modelLabel: String?
    public private(set) var providerLabel: String?
    public let hasEnv: Bool?
    public let skillCount: Int?
    public internal(set) var botDisplayName: String?
    public let nameDiffers: Bool?
    public internal(set) var description: String?
    public let gatewayMode: ProfileGatewayMode?
    public let totalSkills: Int?
    public let enabledSkills: Int?
    public let pendingWrites: Int?
    public let displayNameOverridden: Bool?
    public let canonicalSession: CanonicalSession?
    public let hasAvatar: Bool?
    public let avatarUrl: String?

    /// The server's canonical root and current tip, unlike a titled SessionBranchLink.
    public struct CanonicalSession: Decodable, Equatable, Hashable, Sendable {
        public let sessionId: String?
        public let tipSessionId: String?
    }

    private enum CodingKeys: String, CodingKey {
        case name, path, isDefault, isActive, gatewayRunning, model, provider, modelLabel, providerLabel, hasEnv, skillCount
        case botDisplayName = "displayName"
        case description, canonicalSession, nameDiffers, gatewayMode, totalSkills, enabledSkills, pendingWrites, displayNameOverridden
        case hasAvatar, avatarUrl
    }

    init(name: String?, path: String?, isDefault: Bool?, isActive: Bool?, gatewayRunning: Bool?,
         model: String?, provider: String?, hasEnv: Bool?, skillCount: Int?,
         botDisplayName: String? = nil, description: String? = nil, canonicalSession: CanonicalSession? = nil,
         nameDiffers: Bool? = nil) {
        self.name = name
        self.path = path
        self.isDefault = isDefault
        self.isActive = isActive
        self.gatewayRunning = gatewayRunning
        self.model = model
        self.provider = provider
        self.hasEnv = hasEnv
        self.skillCount = skillCount
        self.botDisplayName = botDisplayName
        self.gatewayMode = nil
        self.totalSkills = nil
        self.enabledSkills = nil
        self.pendingWrites = nil
        self.displayNameOverridden = nil
        self.nameDiffers = nameDiffers
        self.description = description
        self.canonicalSession = canonicalSession
        self.hasAvatar = nil
        self.avatarUrl = nil
    }

    /// Profile writes may omit list labels. A label only carries forward for the same configured ID.
    func keepingModelLabels(from previous: ProfileSummary) -> ProfileSummary {
        var updated = self
        if model == previous.model { updated.modelLabel = modelLabel ?? previous.modelLabel }
        if provider == previous.provider { updated.providerLabel = providerLabel ?? previous.providerLabel }
        return updated
    }

    public var displayName: String {
        if let botDisplayName, !botDisplayName.isEmpty { return botDisplayName }
        guard let name, !name.isEmpty else { return String(localized: "Profile") }
        return name == "default" ? String(localized: "Default") : name
    }

    public var formattedSkills: String? {
        guard let enabledSkills, let totalSkills else { return nil }
        return String(localized: "\(enabledSkills) of \(totalSkills) skills")
    }

    public var normalizedName: String? {
        guard let name else { return nil }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    var botChatAvatarPath: String? {
        hasAvatar == true ? avatarUrl : nil
    }
}

extension ProfilesResponse {
    public var effectiveDefaultProfileName: String? {
        if let active = normalizedProfileName(active) {
            return active
        }

        if let activeProfile = profiles?.first(where: { $0.isActive == true })?.normalizedName {
            return activeProfile
        }

        if let defaultProfile = profiles?.first(where: { $0.isDefault == true })?.normalizedName {
            return defaultProfile
        }

        return profiles?.compactMap(\.normalizedName).first
    }

    public func displayName(for profileName: String?) -> String? {
        guard let profileName = normalizedProfileName(profileName) else { return nil }

        return profile(matching: profileName)?.displayName
            ?? (profileName == "default" ? String(localized: "Default") : profileName)
    }

    public func profile(matching profileName: String?) -> ProfileSummary? {
        guard let profileName = normalizedProfileName(profileName) else { return nil }
        return profiles?.first { $0.normalizedName == profileName }
    }

    private func normalizedProfileName(_ profileName: String?) -> String? {
        guard let profileName else { return nil }
        let trimmed = profileName.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

/// No existing App gateway-mode model; unknown server vocabulary remains readable.
public enum ProfileGatewayMode: Decodable, Equatable, Hashable, Sendable {
    case own, served, parked, standalone, stopped
    case unknown(String)

    public init(from decoder: Decoder) throws {
        let word = try decoder.singleValueContainer().decode(String.self)
        self = switch word {
        case "own": .own
        case "served": .served
        case "parked": .parked
        case "standalone": .standalone
        case "stopped": .stopped
        default: .unknown(word)
        }
    }

    public var title: String {
        switch self {
        case .own: String(localized: "Gateway running")
        case .served: String(localized: "Gateway served by host")
        case .parked: String(localized: "Gateway parked")
        case .standalone: String(localized: "Standalone gateway stopped")
        case .stopped: String(localized: "Gateway stopped")
        case let .unknown(word): word
        }
    }
}
