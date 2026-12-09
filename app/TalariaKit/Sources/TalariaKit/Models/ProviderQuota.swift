import Foundation

/// Sanitized, widget-ready quota sources returned by `GET /api/provider/quotas`.
/// Source IDs are opaque and already scoped by the server to its instance,
/// profile, provider, and credential account, so they can be persisted without
/// storing a server URL or credential-derived identity.
public struct ProviderQuotasResponse: Codable, Equatable, Sendable {
    public let availability: CatalogAvailability?
    public let version: Int?
    public let scopeID: String?
    public let profileID: String?
    let activeProvider: String?
    let requestedSourceID: String?
    public let missingSource: Bool
    public let sources: [ProviderQuotaSource]
    /// Response reference time; coalesced or stale sources retain their own timestamps.
    public let computedAt: String?

    enum CodingKeys: String, CodingKey {
        case availability
        case version
        case computedAt
        case scopeID = "scopeId"
        case profileID = "profileId"
        case activeProvider
        case requestedSourceID = "requestedSourceId"
        case missingSource
        case sources
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        availability = try? container.decodeIfPresent(CatalogAvailability.self, forKey: .availability)
        version = container.decodeLossyIntIfPresent(forKey: .version)
        scopeID = container.decodeLossyStringIfPresent(forKey: .scopeID)
        profileID = container.decodeLossyStringIfPresent(forKey: .profileID)
        activeProvider = container.decodeLossyStringIfPresent(forKey: .activeProvider)
        requestedSourceID = container.decodeLossyStringIfPresent(forKey: .requestedSourceID)
        missingSource = container.decodeLossyBoolIfPresent(forKey: .missingSource) ?? false
        let computedAt = container.decodeLossyStringIfPresent(forKey: .computedAt)
        self.computedAt = computedAt
        sources = ((try? container.decodeIfPresent([ProviderQuotaSource].self, forKey: .sources)) ?? [])
            .filter { !$0.id.isEmpty }
            .map { source in
                var source = source
                source.computedAt = source.computedAt ?? computedAt
                return source
            }
    }
    /// Older servers predate availability and keep their explicit missing-source contract.
    public var hasAuthoritativeMembership: Bool {
        availability.map { $0.authoritative == true } ?? true
    }

    /// Unknown membership retains only a matching server/profile/source generation.
    public func retainingUnconfirmedSources(_ previous: [ProviderQuotaSource], scopeID: String?, generation: String?) -> [ProviderQuotaSource] {
        guard let availability, !hasAuthoritativeMembership,
              let generation, !generation.isEmpty, generation == availability.generation,
              let scopeID, scopeID == self.scopeID
        else { return sources }
        let incomingIDs = Set(sources.map(\.id))
        return sources + previous.filter { !incomingIDs.contains($0.id) }.map { source in
            var source = source
            source.status = availability.status ?? "unavailable"
            source.unavailableReason = availability.unavailableReason
            source.isStale = source.status == "stale"
            if let level = ProviderQuotaUrgency(rawValue: availability.status ?? "unavailable") {
                source.urgency = ProviderQuotaUrgencyLevels(remaining: level, pace: level)
            }
            return source
        }
    }

}

public struct ProviderQuotaSource: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let providerID: String
    public let providerLabel: String
    public let accountLabel: String
    public let isActiveProvider: Bool
    let supported: Bool
    public internal(set) var status: String
    public let plan: String?
    public let windows: [ProviderQuotaWindow]
    public let quota: ProviderQuotaAmount?
    public let details: [String]
    public internal(set) var unavailableReason: String?
    public let retryAfter: String?
    public let fetchedAt: String?
    public let message: String?
    /// Windows the server selected for pace, session, and weekly displays.
    public let paceWindowIndex: Int?
    public let sessionWindowIndex: Int?
    public let weeklyWindowIndex: Int?
    /// The response's `computed_at`, kept per source because targeted refreshes merge sources.
    public internal(set) var computedAt: String?
    /// Server urgency of the windows a widget shows by default; nil from a server that predates it.
    public internal(set) var urgency: ProviderQuotaUrgencyLevels?
    /// TAL-1533: the server shows last-confirmed data for this source.
    public internal(set) var isStale: Bool?
    /// TAL-1533: when a copy of this data turns stale; nil when the server knows no read time.
    public let staleSince: String?

    enum CodingKeys: String, CodingKey {
        case id = "sourceId"
        case providerID = "providerId"
        case providerLabel
        case accountLabel
        case isActiveProvider
        case supported
        case status
        case plan
        case windows
        case quota
        case details
        case unavailableReason
        case retryAfter
        case fetchedAt
        case message
        case paceWindowIndex
        case sessionWindowIndex
        case weeklyWindowIndex
        case computedAt
        case urgency
        case isStale
        case staleSince
    }

    public init(
        id: String,
        providerID: String,
        providerLabel: String,
        accountLabel: String,
        isActiveProvider: Bool = false,
        supported: Bool,
        status: String,
        plan: String? = nil,
        windows: [ProviderQuotaWindow] = [],
        quota: ProviderQuotaAmount? = nil,
        details: [String] = [],
        unavailableReason: String? = nil,
        retryAfter: String? = nil,
        fetchedAt: String? = nil,
        message: String? = nil,
        paceWindowIndex: Int? = nil,
        sessionWindowIndex: Int? = nil,
        weeklyWindowIndex: Int? = nil,
        computedAt: String? = nil,
        urgency: ProviderQuotaUrgencyLevels? = nil,
        isStale: Bool? = nil,
        staleSince: String? = nil
    ) {
        self.id = id
        self.providerID = providerID
        self.providerLabel = providerLabel
        self.accountLabel = accountLabel
        self.isActiveProvider = isActiveProvider
        self.supported = supported
        self.status = status
        self.plan = plan
        self.windows = windows
        self.quota = quota
        self.details = details
        self.unavailableReason = unavailableReason
        self.retryAfter = retryAfter
        self.fetchedAt = fetchedAt
        self.message = message
        self.paceWindowIndex = paceWindowIndex
        self.sessionWindowIndex = sessionWindowIndex
        self.weeklyWindowIndex = weeklyWindowIndex
        self.computedAt = computedAt
        self.urgency = urgency
        self.isStale = isStale
        self.staleSince = staleSince
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.decodeLossyStringIfPresent(forKey: .id) ?? ""
        providerID = container.decodeLossyStringIfPresent(forKey: .providerID) ?? ""
        providerLabel = container.decodeLossyStringIfPresent(forKey: .providerLabel) ?? providerID
        accountLabel = container.decodeLossyStringIfPresent(forKey: .accountLabel) ?? providerLabel
        isActiveProvider = container.decodeLossyBoolIfPresent(forKey: .isActiveProvider) ?? false
        supported = container.decodeLossyBoolIfPresent(forKey: .supported) ?? false
        status = container.decodeLossyStringIfPresent(forKey: .status) ?? "unavailable"
        plan = container.decodeLossyStringIfPresent(forKey: .plan)
        windows = (try? container.decodeIfPresent([ProviderQuotaWindow].self, forKey: .windows)) ?? []
        quota = try? container.decodeIfPresent(ProviderQuotaAmount.self, forKey: .quota)
        details = (try? container.decodeIfPresent([String].self, forKey: .details)) ?? []
        unavailableReason = container.decodeLossyStringIfPresent(forKey: .unavailableReason)
        retryAfter = container.decodeLossyStringIfPresent(forKey: .retryAfter)
        fetchedAt = container.decodeLossyStringIfPresent(forKey: .fetchedAt)
        message = container.decodeLossyStringIfPresent(forKey: .message)
        paceWindowIndex = container.decodeLossyIntIfPresent(forKey: .paceWindowIndex)
        sessionWindowIndex = container.decodeLossyIntIfPresent(forKey: .sessionWindowIndex)
        weeklyWindowIndex = container.decodeLossyIntIfPresent(forKey: .weeklyWindowIndex)
        computedAt = container.decodeLossyStringIfPresent(forKey: .computedAt)
        urgency = try? container.decodeIfPresent(ProviderQuotaUrgencyLevels.self, forKey: .urgency)
        isStale = container.decodeLossyBoolIfPresent(forKey: .isStale)
        staleSince = container.decodeLossyStringIfPresent(forKey: .staleSince)
    }
}

public struct ProviderQuotaWindow: Codable, Equatable, Sendable {
    public let label: String
    public let windowSeconds: Int?
    public let usedPercent: Double?
    public let remainingPercent: Double?
    public let resetAt: String?
    public let detail: String?
    public let pace: ProviderQuotaWindowPace?
    public let forecast: ProviderQuotaWindowForecast?
    /// Whether the server's burn-rate breakpoints apply to this window.
    public let projectionEligible: Bool?
    /// Server urgency of this window per colour basis; nil from a server that predates it.
    public let urgency: ProviderQuotaUrgencyLevels?
    /// `pace` describes a window that reset by the server's read; nil from a server that predates TAL-1533.
    public let paceNeedsRefresh: Bool?
    /// TAL-2967: the server's short-form key (`5h`, `week`, `month`) the App words; nil when the label has none.
    public let shortLabel: String?
    /// TAL-2967: one of the windows a compact surface shows; nil from a server that predates it.
    public let compact: Bool?

    enum CodingKeys: String, CodingKey {
        case label
        case windowSeconds
        case usedPercent
        case remainingPercent
        case resetAt
        case detail
        case pace
        case forecast
        case projectionEligible
        case urgency
        case paceNeedsRefresh
        case shortLabel
        case compact
    }

    public init(
        label: String,
        windowSeconds: Int? = nil,
        usedPercent: Double? = nil,
        remainingPercent: Double? = nil,
        resetAt: String? = nil,
        detail: String? = nil,
        pace: ProviderQuotaWindowPace? = nil,
        forecast: ProviderQuotaWindowForecast? = nil,
        projectionEligible: Bool? = nil,
        urgency: ProviderQuotaUrgencyLevels? = nil,
        paceNeedsRefresh: Bool? = nil,
        shortLabel: String? = nil,
        compact: Bool? = nil
    ) {
        self.label = label
        self.windowSeconds = windowSeconds
        self.usedPercent = usedPercent
        self.remainingPercent = remainingPercent
        self.resetAt = resetAt
        self.detail = detail
        self.pace = pace
        self.forecast = forecast
        self.projectionEligible = projectionEligible
        self.urgency = urgency
        self.paceNeedsRefresh = paceNeedsRefresh
        self.shortLabel = shortLabel
        self.compact = compact
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        label = container.decodeLossyStringIfPresent(forKey: .label) ?? String(localized: "Quota")
        windowSeconds = container.decodeLossyIntIfPresent(forKey: .windowSeconds)
        usedPercent = container.decodeLossyDoubleIfPresent(forKey: .usedPercent)
        remainingPercent = container.decodeLossyDoubleIfPresent(forKey: .remainingPercent)
        resetAt = container.decodeLossyStringIfPresent(forKey: .resetAt)
        detail = container.decodeLossyStringIfPresent(forKey: .detail)
        pace = try? container.decodeIfPresent(ProviderQuotaWindowPace.self, forKey: .pace)
        forecast = try? container.decodeIfPresent(ProviderQuotaWindowForecast.self, forKey: .forecast)
        projectionEligible = container.decodeLossyBoolIfPresent(forKey: .projectionEligible)
        urgency = try? container.decodeIfPresent(ProviderQuotaUrgencyLevels.self, forKey: .urgency)
        paceNeedsRefresh = container.decodeLossyBoolIfPresent(forKey: .paceNeedsRefresh)
        shortLabel = try container.decodeIfPresent(String.self, forKey: .shortLabel)
        compact = try container.decodeIfPresent(Bool.self, forKey: .compact)
    }
}

/// The server's quota classification (TAL-411); clients only render it.
public enum ProviderQuotaUrgency: String, Codable, Equatable, Sendable {
    case healthy
    case warning
    case critical
    case stale
    case unavailable
}

/// Server urgency per colour basis: quota remaining, or pace and burn rate.
public struct ProviderQuotaUrgencyLevels: Codable, Equatable, Sendable {
    public let remaining: ProviderQuotaUrgency
    public let pace: ProviderQuotaUrgency

    public init(remaining: ProviderQuotaUrgency, pace: ProviderQuotaUrgency) {
        self.remaining = remaining
        self.pace = pace
    }

    public func level(for basis: ProviderQuotaWidgetColorBasis) -> ProviderQuotaUrgency {
        basis == .pace ? pace : remaining
    }
}

/// Server-computed pace of one window, as of the source's `computedAt`.
public struct ProviderQuotaWindowPace: Codable, Equatable, Sendable {
    public let expectedRemainingPercent: Double
    public let paceDeltaPercent: Double
    public let burnRate: Double
    public let minutesToReset: Double
    public let projectedMinutesToEmpty: Double?
    public let elapsedMinutes: Double
    /// The window's reset; a cached pace past it describes the previous window.
    public let validUntil: String?
    /// Server comparison with its pace tolerance: `over`, `on`, or `under`; nil from a server that predates it.
    public let status: String?

    public init(
        expectedRemainingPercent: Double,
        paceDeltaPercent: Double,
        burnRate: Double,
        minutesToReset: Double,
        projectedMinutesToEmpty: Double? = nil,
        elapsedMinutes: Double,
        validUntil: String? = nil,
        status: String? = nil
    ) {
        self.expectedRemainingPercent = expectedRemainingPercent
        self.paceDeltaPercent = paceDeltaPercent
        self.burnRate = burnRate
        self.minutesToReset = minutesToReset
        self.projectedMinutesToEmpty = projectedMinutesToEmpty
        self.elapsedMinutes = elapsedMinutes
        self.validUntil = validUntil
        self.status = status
    }

    public func isValid(at date: Date) -> Bool {
        guard let validUntil = ProviderQuotaDateParser.date(from: validUntil) else { return false }
        return date < validUntil
    }
}

/// Server-computed forecast of one window: the budget until reset and whether it lasts.
public struct ProviderQuotaWindowForecast: Codable, Equatable, Sendable {
    public enum Outcome: String, Codable, Sendable {
        case safe
        case warning
    }

    public enum BudgetUnit: String, Codable, Sendable {
        case hour
        case day
    }

    public let outcome: Outcome
    public let budgetUnit: BudgetUnit
    public let budgetPercent: Double?
    /// Projected empty minus reset; negative empties early, nil when no depletion is projected.
    public let depletionMarginMinutes: Double?

    public init(outcome: Outcome, budgetUnit: BudgetUnit, budgetPercent: Double? = nil, depletionMarginMinutes: Double? = nil) {
        self.outcome = outcome
        self.budgetUnit = budgetUnit
        self.budgetPercent = budgetPercent
        self.depletionMarginMinutes = depletionMarginMinutes
    }
}

/// OpenRouter credits: the provider's amounts, their unit, the server's cap decision and its percents of that cap.
public struct ProviderQuotaAmount: Codable, Equatable, Sendable {
    public let limitRemaining: Double?
    public let usage: Double?
    public let limit: Double?
    /// ISO 4217 code of the amounts; nil when the unit is unknown.
    public let currency: String?
    /// The server's cap decision; a missing value means uncapped.
    public let isCapped: Bool
    public let percentUsed: Double?
    public let percentRemaining: Double?
    public let overLimit: Bool?

    enum CodingKeys: String, CodingKey {
        case limitRemaining
        case usage
        case limit
        case currency
        case isCapped
        case percentUsed
        case percentRemaining
        case overLimit
    }

    init(
        limitRemaining: Double? = nil,
        usage: Double? = nil,
        limit: Double? = nil,
        currency: String? = nil,
        isCapped: Bool = false,
        percentUsed: Double? = nil,
        percentRemaining: Double? = nil,
        overLimit: Bool? = nil
    ) {
        self.limitRemaining = limitRemaining
        self.usage = usage
        self.limit = limit
        self.currency = currency
        self.isCapped = isCapped
        self.percentUsed = percentUsed
        self.percentRemaining = percentRemaining
        self.overLimit = overLimit
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        limitRemaining = container.decodeLossyDoubleIfPresent(forKey: .limitRemaining)
        usage = container.decodeLossyDoubleIfPresent(forKey: .usage)
        limit = container.decodeLossyDoubleIfPresent(forKey: .limit)
        currency = container.decodeLossyStringIfPresent(forKey: .currency)
        isCapped = container.decodeLossyBoolIfPresent(forKey: .isCapped) ?? false
        percentUsed = container.decodeLossyDoubleIfPresent(forKey: .percentUsed)
        percentRemaining = container.decodeLossyDoubleIfPresent(forKey: .percentRemaining)
        overLimit = container.decodeLossyBoolIfPresent(forKey: .overLimit)
    }
}

public enum ProviderQuotaDateParser {
    public static func date(from value: String?) -> Date? {
        guard let value else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions.insert(.withFractionalSeconds)
        return ISO8601DateFormatter().date(from: value) ?? fractional.date(from: value)
    }
}
