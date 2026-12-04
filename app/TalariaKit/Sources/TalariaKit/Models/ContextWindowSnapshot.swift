import Foundation

/// The context ring's figures. The server computes the used tokens, the window, and both percents (TAL-299);
/// a nil figure means unknown, and the ring then shows no percentage.
public struct ContextWindowSnapshot: Decodable, Equatable, Sendable {
    let contextUsedTokens: Int?
    let contextWindowTokens: Int?
    let contextUsagePercent: Int?
    let contextThresholdPercent: Int?
    let thresholdTokens: Int?
    public let inputTokens: Int?
    public let outputTokens: Int?
    public let estimatedCost: Double?
    public let tokensPerSecond: Double?
    public let durationSeconds: Double?
    public private(set) var promptCache: PromptCacheStatus?

    enum CodingKeys: String, CodingKey {
        case contextUsedTokens = "context_used_tokens"
        case contextWindowTokens = "context_window_tokens"
        case contextUsagePercent = "context_usage_percent"
        case contextThresholdPercent = "context_threshold_percent"
        case thresholdTokens = "threshold_tokens"
        case inputTokens = "input_tokens"
        case outputTokens = "output_tokens"
        case estimatedCost = "estimated_cost"
        case tokensPerSecond = "tps"
        case durationSeconds = "duration_seconds"
        case promptCache = "prompt_cache"
    }

    public init(
        contextUsedTokens: Int?,
        contextWindowTokens: Int?,
        contextUsagePercent: Int?,
        contextThresholdPercent: Int? = nil,
        thresholdTokens: Int?,
        inputTokens: Int?,
        outputTokens: Int?,
        estimatedCost: Double?,
        tokensPerSecond: Double? = nil,
        durationSeconds: Double? = nil,
        promptCache: PromptCacheStatus? = nil
    ) {
        self.contextUsedTokens = contextUsedTokens
        self.contextWindowTokens = contextWindowTokens
        self.contextUsagePercent = contextUsagePercent
        self.contextThresholdPercent = contextThresholdPercent
        self.thresholdTokens = thresholdTokens
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.estimatedCost = estimatedCost
        self.tokensPerSecond = tokensPerSecond
        self.durationSeconds = durationSeconds
        self.promptCache = promptCache
    }

    public init(session: SessionDetail) {
        self.init(
            contextUsedTokens: session.contextUsedTokens,
            contextWindowTokens: session.contextWindowTokens,
            contextUsagePercent: session.contextUsagePercent,
            contextThresholdPercent: session.contextThresholdPercent,
            thresholdTokens: session.thresholdTokens,
            inputTokens: session.inputTokens,
            outputTokens: session.outputTokens,
            estimatedCost: session.estimatedCost,
            promptCache: session.promptCache
        )
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        contextUsedTokens = container.decodeLossyIntIfPresent(forKey: .contextUsedTokens)
        contextWindowTokens = container.decodeLossyIntIfPresent(forKey: .contextWindowTokens)
        contextUsagePercent = container.decodeLossyIntIfPresent(forKey: .contextUsagePercent)
        contextThresholdPercent = container.decodeLossyIntIfPresent(forKey: .contextThresholdPercent)
        thresholdTokens = container.decodeLossyIntIfPresent(forKey: .thresholdTokens)
        inputTokens = container.decodeLossyIntIfPresent(forKey: .inputTokens)
        outputTokens = container.decodeLossyIntIfPresent(forKey: .outputTokens)
        estimatedCost = container.decodeLossyDoubleIfPresent(forKey: .estimatedCost)
        tokensPerSecond = container.decodeLossyDoubleIfPresent(forKey: .tokensPerSecond)
        durationSeconds = container.decodeLossyDoubleIfPresent(forKey: .durationSeconds)
        promptCache = try? container.decodeIfPresent(PromptCacheStatus.self, forKey: .promptCache)
    }

    func withPromptCache(_ status: PromptCacheStatus?) -> Self {
        var snapshot = self
        snapshot.promptCache = status
        return snapshot
    }
}

/// The server's live cache projection. Unknown is represented by the field's absence.
public enum PromptCacheStatus: Decodable, Equatable, Sendable {
    case live(until: ContinuousClock.Instant)
    case cold

    private enum CodingKeys: String, CodingKey {
        case state, remainingSeconds
        case wireRemainingSeconds = "remaining_seconds"
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .state) {
        case "cold":
            self = .cold
        case "live":
            // SessionDetail uses convertFromSnakeCase, while stream usage uses literal wire keys.
            let key: CodingKeys = container.contains(.remainingSeconds) ? .remainingSeconds : .wireRemainingSeconds
            let remaining = try container.decode(Double.self, forKey: key)
            guard remaining > 0, remaining <= 253_402_300_799 else {
                throw DecodingError.dataCorruptedError(forKey: key, in: container, debugDescription: "Invalid prompt cache duration")
            }
            // The Agent host and the phone may disagree on wall time.
            self = .live(until: .now.advanced(by: .seconds(remaining)))
        default:
            throw DecodingError.dataCorruptedError(forKey: .state, in: container, debugDescription: "Unknown prompt cache state")
        }
    }
}

public enum ContextWindowFormatter {
    public static func tokensLabel(from snapshot: ContextWindowSnapshot, locale: Locale = .current) -> String {
        guard let used = snapshot.contextUsedTokens, let total = snapshot.contextWindowTokens else {
            return String(localized: "Unavailable")
        }
        return "\(formatTokens(used, locale: locale)) / \(formatTokens(total, locale: locale))"
    }

    public static func inputTokensLabel(from snapshot: ContextWindowSnapshot) -> String {
        guard let tokens = snapshot.inputTokens else { return String(localized: "Unavailable") }
        return formatTokens(tokens)
    }

    public static func outputTokensLabel(from snapshot: ContextWindowSnapshot) -> String {
        guard let tokens = snapshot.outputTokens else { return String(localized: "Unavailable") }
        return formatTokens(tokens)
    }

    public static func thresholdLabel(from snapshot: ContextWindowSnapshot) -> String {
        guard let threshold = snapshot.thresholdTokens, threshold > 0 else {
            return String(localized: "Unavailable")
        }
        return formatTokens(threshold)
    }

    public static func costLabel(from snapshot: ContextWindowSnapshot, locale: Locale = .current) -> String {
        guard let cost = snapshot.estimatedCost else {
            return String(localized: "Unavailable")
        }
        return cost.formattedCost(precision: 4, locale: locale)
    }

    /// The context popover's prompt-cache row (TAL-2864): "Warm · 12m", "Warm · <1m" or "Cold"; nil without a state.
    public static func promptCacheLabel(from snapshot: ContextWindowSnapshot, now: ContinuousClock.Instant = .now, locale: Locale = .current) -> String? {
        promptCacheWords(snapshot, now: now, locale: locale)?.row
    }

    /// The same state as the context ring's VoiceOver words.
    public static func promptCacheSpokenLabel(from snapshot: ContextWindowSnapshot, now: ContinuousClock.Instant = .now, locale: Locale = .current) -> String? {
        promptCacheWords(snapshot, now: now, locale: locale)?.spoken
    }

    private static func promptCacheWords(_ snapshot: ContextWindowSnapshot, now: ContinuousClock.Instant, locale: Locale) -> (row: String, spoken: String)? {
        switch snapshot.promptCache {
        case nil:
            return nil
        case .cold:
            return (String(localized: "Cold"), String(localized: "Prompt cache cold"))
        case .live(let deadline):
            // At zero, keep the server's live state until it sends a new state.
            let minutes = max(0, now.duration(to: deadline).components.seconds / 60)
            let duration = Duration.seconds(max(1, minutes) * 60)
            let units: Set<Duration.UnitsFormatStyle.Unit> = minutes >= 60 ? [.hours, .minutes] : [.minutes]
            let compact = duration.formatted(.units(allowed: units, width: .narrow).locale(locale))
            let wide = duration.formatted(.units(allowed: units, width: .wide).locale(locale))
            guard minutes > 0 else {
                return (String(localized: "Warm · \("<" + compact)"), String(localized: "Prompt cache warm for less than a minute"))
            }
            return (String(localized: "Warm · \(compact)"), String(localized: "Prompt cache warm for about \(wide)"))
        }
    }

    static func formatTokens(_ count: Int, locale: Locale = .current) -> String {
        let style = FloatingPointFormatStyle<Double>.number
            .precision(.fractionLength(1)).grouping(.never).locale(locale)
        if count >= 1_000_000 {
            return (Double(count) / 1_000_000).formatted(style) + "M"
        } else if count >= 1_000 {
            return (Double(count) / 1_000).formatted(style) + "K"
        } else {
            return "\(count)"
        }
    }
}
