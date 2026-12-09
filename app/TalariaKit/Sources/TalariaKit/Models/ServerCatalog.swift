import Foundation

/// Server-owned catalog authority, shared by models, providers and quota sources.
public struct CatalogAvailability: Codable, Equatable, Sendable {
    public let status: String?
    public let authoritative: Bool?
    public let unavailableReason: String?
    public let generation: String?

    public var displayLabel: String? {
        switch status {
        case "stale": String(localized: "Last-confirmed data")
        case "unavailable": String(localized: "Temporarily unavailable")
        default: nil
        }
    }
}

public struct ModelsResponse: Decodable, Equatable, Sendable {
    public let availability: CatalogAvailability?
    public let favorites: [ModelPreference]?
    let favoriteModels: [JSONValue]?
    let visibleFavoriteModels: [JSONValue]?
    public let profile: String?
    public let preferencesSupported: Bool?
    public let providers: [ModelPickerProvider]?
    public let totalCount: Int?
    let groups: [JSONValue]?
    public let defaultModel: String?
    public let activeProvider: String?
    /// The server's split of `defaultModel` (TAL-301).
    public let defaultProviderID: String?
    public let defaultBareID: String?
    /// The catalog entry the server says the default selects.
    public let defaultOptionID: String?

    private enum CodingKeys: String, CodingKey {
        case availability, favorites, favoriteModels, visibleFavoriteModels, profile, preferencesSupported, providers, totalCount
        case groups
        case defaultModel
        case activeProvider
        case defaultProviderID = "defaultProviderId"
        case defaultBareID = "defaultBareId"
        case defaultOptionID = "defaultOptionId"
    }
}

public struct CommandsResponse: Decodable, Equatable, Sendable {
    public let commands: [AgentCommand]?
}

/// `POST /api/commands/exec`: the command's output, as the server words it.
public struct CommandExecResponse: Decodable, Equatable, Sendable {
    public let output: String?
}

/// One entry in the server's slash-command catalog (`GET /api/commands`, TAL-314): client-handled commands first, then
/// the Agent registry, in display order.
public struct AgentCommand: Decodable, Equatable, Identifiable, Sendable {
    private let fallbackIdentity = DecodedIdentityToken()
    public var id: String { name ?? fallbackIdentity.value }

    public let name: String?
    public let description: String?
    let category: String?
    let aliases: [String]?
    public let argsHint: String?
    public let cliOnly: Bool?
    public let gatewayOnly: Bool?
    /// `client` or `agent`; absent from servers that predate the catalog.
    let handler: String?
    /// The clients that can run the command (`web`, `ios`).
    let clients: [String]?
    /// English text a client outside `clients` shows when the command is typed.
    let unsupportedMessage: String?
    /// The server runs the command through `POST /api/commands/exec` (TAL-561); absent from older servers.
    let exec: Bool?

    enum CodingKeys: String, CodingKey {
        case name
        case description
        case category
        case aliases
        case argsHint
        case cliOnly
        case gatewayOnly
        case handler
        case clients
        case unsupportedMessage
        case exec
    }

    init(
        name: String?,
        description: String? = nil,
        category: String? = nil,
        aliases: [String]? = nil,
        argsHint: String? = nil,
        cliOnly: Bool? = nil,
        gatewayOnly: Bool? = nil,
        handler: String? = nil,
        clients: [String]? = nil,
        unsupportedMessage: String? = nil,
        exec: Bool? = nil
    ) {
        self.name = name
        self.description = description
        self.category = category
        self.aliases = aliases
        self.argsHint = argsHint
        self.cliOnly = cliOnly
        self.gatewayOnly = gatewayOnly
        self.handler = handler
        self.clients = clients
        self.unsupportedMessage = unsupportedMessage
        self.exec = exec
    }

    /// A catalog entry carries `handler` and `clients`; rows from older servers carry neither and are never suggested.
    var isCatalogEntry: Bool { handler != nil && clients != nil }
    var runsOnIOS: Bool { clients?.contains("ios") == true }
    var isClientHandled: Bool { handler == "client" }
    var runsOnServer: Bool { exec == true }

    /// The catalog's documented filter: the name or any alias starts with `prefix`, case-insensitively.
    func matches(prefix: String) -> Bool {
        let lower = prefix.lowercased()
        return lower.isEmpty || names.contains { $0.hasPrefix(lower) }
    }

    func resolves(_ typedName: String) -> Bool {
        names.contains(typedName.lowercased())
    }

    private var names: [String] {
        ([name].compactMap { $0 } + (aliases ?? [])).map { $0.lowercased() }
    }
}

extension Array where Element == AgentCommand {
    /// The catalog entry a typed name or alias resolves to.
    func entry(named typedName: String) -> AgentCommand? {
        first { $0.isCatalogEntry && $0.resolves(typedName) }
    }
}

/// `GET /api/providers` — read-only provider status (#26). Shape verified against
/// the live server (2026-07-02) and upstream `api/providers.py::get_providers()`
/// @ `312d3fab`: standard entries carry the full field set, while entries derived
/// from `custom_providers` in config.yaml (`is_custom == true`) omit `is_oauth`,
/// `auth_error`, `is_self_hosted`, `base_url`, and `is_plugin_provider` — so every
/// field stays optional and decoding never fails on a partial entry.
public struct ProvidersResponse: Decodable, Equatable, Sendable {
    public let availability: CatalogAvailability?
    public let providers: [ProviderSummary]?
    public let activeProvider: String?

    init(providers: [ProviderSummary]?, activeProvider: String?, availability: CatalogAvailability? = nil) {
        self.availability = availability
        self.providers = providers
        self.activeProvider = activeProvider
    }
}


/// One provider entry from `GET /api/providers`. The server decides the Active
/// badge (`isActive`) and the key badge (`keySourceKind`, TAL-603); `keySource`
/// is the raw source a `keySourceKind` of `other` shows.
public struct ProviderSummary: Decodable, Equatable, Sendable {
    public let id: String?
    public let displayName: String?
    public let hasKey: Bool?
    let configurable: Bool?
    let isSelfHosted: Bool?
    let baseUrl: String?
    let isPluginProvider: Bool?
    let isOauth: Bool?
    let isCustom: Bool?
    public let keySource: String?
    /// `env`, `oauth`, `config`, `pool`, `plugin` or `other`; nil without a credential or from an older server.
    public let keySourceKind: String?
    /// Nil from a pre-TAL-603 server.
    public let isActive: Bool?
    public let authError: String?
    public let models: [ProviderModel]?
    /// Size of the provider's complete catalog, never below `models.count`. Exceeds it
    /// when the server trims the list to a featured subset (e.g. large Nous Portal accounts).
    public let modelsTotal: Double?

    init(
        id: String?,
        displayName: String? = nil,
        hasKey: Bool? = nil,
        configurable: Bool? = nil,
        isSelfHosted: Bool? = nil,
        baseUrl: String? = nil,
        isPluginProvider: Bool? = nil,
        isOauth: Bool? = nil,
        isCustom: Bool? = nil,
        keySource: String? = nil,
        keySourceKind: String? = nil,
        isActive: Bool? = nil,
        authError: String? = nil,
        models: [ProviderModel]? = nil,
        modelsTotal: Double? = nil
    ) {
        self.id = id
        self.displayName = displayName
        self.hasKey = hasKey
        self.configurable = configurable
        self.isSelfHosted = isSelfHosted
        self.baseUrl = baseUrl
        self.isPluginProvider = isPluginProvider
        self.isOauth = isOauth
        self.isCustom = isCustom
        self.keySource = keySource
        self.keySourceKind = keySourceKind
        self.isActive = isActive
        self.authError = authError
        self.models = models
        self.modelsTotal = modelsTotal
    }
}

/// A model entry inside a provider's `models` list. Upstream normally emits
/// `{ "id": …, "label": … }` objects, but the docs historically described bare
/// model-ID strings — both shapes decode.
public struct ProviderModel: Decodable, Equatable, Sendable {
    public let id: String?
    public let label: String?

    init(id: String?, label: String? = nil) {
        self.id = id
        self.label = label
    }

    enum CodingKeys: String, CodingKey {
        case id
        case label
    }

    public init(from decoder: Decoder) throws {
        if let single = try? decoder.singleValueContainer(),
           let raw = try? single.decode(String.self) {
            id = raw
            label = raw
            return
        }

        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.decodeLossyStringIfPresent(forKey: .id)
        label = container.decodeLossyStringIfPresent(forKey: .label)
    }
}

/// Server preference identity. ModelFavoriteKey retains the older device-storage encoding.
public struct ModelPreference: Codable, Equatable, Hashable, Sendable {
    public let providerID: String
    public let model: String
    public init(providerID: String, model: String) { self.providerID = providerID; self.model = model }
    private enum CodingKeys: String, CodingKey { case providerID = "providerId", model }
}

/// A provider choice remains available even when its filtered catalog is empty.
public struct ModelPickerProvider: Decodable, Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String
}

public struct ModelPreferenceWriteResponse: Decodable, Sendable {
    public let ok: Bool
}


/// `GET /api/settings` (the saved-settings body `POST /api/settings` echoes the
/// same shape back). The server returns ~75 keys; we decode only the ones with
/// a consumer or near-term use (#19). Every field is optional and lossy-decoded
/// — servers omit keys freely and we never crash on an unexpected shape.
