import Foundation
import WidgetKit

/// A provider quota source cached for widgets, with the scope it was read in and when this copy was saved.
@dynamicMemberLookup
public struct ProviderQuotaWidgetSource: Codable, Equatable, Identifiable, Sendable {
    public let source: ProviderQuotaSource
    public let scopeID: String
    public let scopeLabel: String
    let cachedAt: Date

    public init(
        _ source: ProviderQuotaSource,
        scopeID: String = "qscope_default",
        scopeLabel: String = "Default",
        cachedAt: Date = Date()
    ) {
        self.source = source
        self.scopeID = scopeID
        self.scopeLabel = scopeLabel
        self.cachedAt = cachedAt
    }

    private enum CodingKeys: String, CodingKey { case source, scopeID, scopeLabel, cachedAt }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        guard container.contains(.source) else {
            self = try FlatSnapshotSource(from: decoder).widgetSource
            return
        }
        source = try container.decode(ProviderQuotaSource.self, forKey: .source)
        scopeID = try container.decode(String.self, forKey: .scopeID)
        scopeLabel = try container.decode(String.self, forKey: .scopeLabel)
        cachedAt = try container.decode(Date.self, forKey: .cachedAt)
    }
}

/// The flat widget source that v1.27.0 and earlier saved, so a widget keeps its cached figures after the update while
/// the server is unreachable. Delete once v1.27 is older than the newest Stable minor and the two before it.
private struct FlatSnapshotSource: Decodable {
    let sourceID: String
    let scopeID: String
    let scopeLabel: String
    let cachedAt: Date
    let providerID: String?
    let providerLabel: String
    let accountLabel: String
    let isActiveProvider: Bool
    let status: String
    let unavailableReason: String?
    let plan: String?
    let windows: [ProviderQuotaWindow]
    let quota: ProviderQuotaAmount?
    let retryAfter: String?
    let fetchedAt: String?
    let paceWindowIndex: Int?
    let sessionWindowIndex: Int?
    let weeklyWindowIndex: Int?
    let computedAt: String?
    let urgency: ProviderQuotaUrgencyLevels?
    let isStale: Bool?
    let staleSince: String?

    var widgetSource: ProviderQuotaWidgetSource {
        ProviderQuotaWidgetSource(
            ProviderQuotaSource(
                id: sourceID, providerID: providerID ?? "", providerLabel: providerLabel, accountLabel: accountLabel,
                isActiveProvider: isActiveProvider, supported: true, status: status, plan: plan, windows: windows,
                quota: quota, unavailableReason: unavailableReason, retryAfter: retryAfter, fetchedAt: fetchedAt,
                paceWindowIndex: paceWindowIndex, sessionWindowIndex: sessionWindowIndex,
                weeklyWindowIndex: weeklyWindowIndex, computedAt: computedAt, urgency: urgency, isStale: isStale,
                staleSince: staleSince
            ),
            scopeID: scopeID, scopeLabel: scopeLabel, cachedAt: cachedAt
        )
    }
}

extension ProviderQuotaWidgetSource {

    public subscript<Value>(dynamicMember keyPath: KeyPath<ProviderQuotaSource, Value>) -> Value {
        source[keyPath: keyPath]
    }

    public var id: String { source.id }
    public var sourceID: String { source.id }
    public var freshnessDate: Date { ProviderQuotaDateParser.date(from: source.fetchedAt) ?? cachedAt }

    func withCachedAt(_ cachedAt: Date) -> ProviderQuotaWidgetSource {
        ProviderQuotaWidgetSource(source, scopeID: scopeID, scopeLabel: scopeLabel, cachedAt: cachedAt)
    }

    /// The server's stale decision, or a copy shown past its `staleSince` (a widget's cached snapshot).
    public func isStale(at date: Date) -> Bool {
        // Old-server fallback (TAL-1533): the stale status, and 15 minutes after the provider read.
        let since = ProviderQuotaDateParser.date(from: source.staleSince)
            ?? freshnessDate.addingTimeInterval(ProviderQuotaWidgetSnapshot.staleAfter)
        return (source.isStale ?? (source.status == "stale")) || date > since
    }
}

public struct ProviderQuotaWidgetSnapshot: Codable, Equatable, Sendable {
    public static let staleAfter: TimeInterval = 15 * 60

    let updatedAt: Date
    public let sources: [ProviderQuotaWidgetSource]
    public let serverID: String?
    public let profileID: String?
    public let sourceGeneration: String?

    public init(updatedAt: Date, sources: [ProviderQuotaWidgetSource], serverID: String? = nil, profileID: String? = nil, sourceGeneration: String? = nil) {
        self.serverID = serverID
        self.profileID = profileID
        self.sourceGeneration = sourceGeneration
        self.updatedAt = updatedAt
        self.sources = sources
    }

    func isStale(at date: Date = Date(), maximumAge: TimeInterval = staleAfter) -> Bool {
        date.timeIntervalSince(updatedAt) > maximumAge
    }
}

/// `@unchecked Sendable` is safe: the one stored property is immutable and `UserDefaults` is thread-safe.
public struct ProviderQuotaWidgetSnapshotStore: @unchecked Sendable {
    public static let widgetKind = "ProviderQuotaWidget"
    public static let paceWidgetKind = "ProviderQuotaPaceWidget"
    public static let storageKey = "providerQuotaWidgetSnapshot.v1"

    private let defaults: UserDefaults?

    public init(defaults: UserDefaults? = UserDefaults(suiteName: Self.appGroupIdentifier)) {
        self.defaults = defaults
    }

    @discardableResult
    public func save(
        scopeID: String,
        sources: [ProviderQuotaWidgetSource],
        updatedSourceIDs: Set<String>? = nil,
        serverID: String? = nil,
        profileID: String? = nil,
        sourceGeneration: String? = nil
    ) -> Bool {
        guard sources.allSatisfy({ $0.scopeID == scopeID }) else { return false }
        let previous = Dictionary(uniqueKeysWithValues: (load()?.sources ?? []).map { ($0.sourceID, $0) })
        let persistedSources = sources.map { source in
            guard let updatedSourceIDs,
                  !updatedSourceIDs.contains(source.sourceID),
                  let previous = previous[source.sourceID]
            else {
                return source
            }
            return source.withCachedAt(previous.cachedAt)
        }
        guard let defaults,
              let data = try? JSONEncoder().encode(
                ProviderQuotaWidgetSnapshot(updatedAt: Date(), sources: persistedSources, serverID: serverID, profileID: profileID, sourceGeneration: sourceGeneration)
              )
        else {
            return false
        }
        defaults.set(data, forKey: Self.storageKey)
        return true
    }

    public func load() -> ProviderQuotaWidgetSnapshot? {
        guard let data = defaults?.data(forKey: Self.storageKey),
              let snapshot = try? JSONDecoder().decode(ProviderQuotaWidgetSnapshot.self, from: data)
        else { return nil }
        // A snapshot cached from an older server can repeat a source id; every reader
        // looks rows up by id, so keep the first row per id.
        var seen = Set<String>()
        return ProviderQuotaWidgetSnapshot(
            updatedAt: snapshot.updatedAt,
            sources: snapshot.sources.filter { seen.insert($0.sourceID).inserted },
            serverID: snapshot.serverID, profileID: snapshot.profileID, sourceGeneration: snapshot.sourceGeneration
        )
    }

    @discardableResult
    public func clear() -> Bool {
        guard let defaults, defaults.object(forKey: Self.storageKey) != nil else { return false }
        defaults.removeObject(forKey: Self.storageKey)
        return true
    }

    public static var appGroupIdentifier: String {
        Bundle.main.object(forInfoDictionaryKey: "TalariaAppGroupIdentifier") as? String
            ?? "group.dev.kil.talaria"
    }

    public static var appGroupDefaults: UserDefaults {
        UserDefaults(suiteName: appGroupIdentifier) ?? .standard
    }

    public static func reloadTimelines() {
        WidgetCenter.shared.reloadTimelines(ofKind: widgetKind)
        WidgetCenter.shared.reloadTimelines(ofKind: paceWidgetKind)
    }
}
