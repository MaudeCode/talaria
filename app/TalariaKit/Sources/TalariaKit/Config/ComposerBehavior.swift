import Foundation

public enum StreamingSendBehavior: String, CaseIterable, Identifiable, Sendable {
    case steer
    case interrupt
    case queue

    public static let storageKey = "streamingSendBehavior"

    public var id: String { rawValue }

    var title: String {
        switch self {
        case .steer:
            "Steer"
        case .interrupt:
            "Interrupt"
        case .queue:
            "Queue"
        }
    }

    public var settingsDescription: String {
        switch self {
        case .steer:
            String(localized: "Steer active response")
        case .interrupt:
            String(localized: "Stop and send")
        case .queue:
            String(localized: "Send after response")
        }
    }

    /// The other way to send while a reply runs, for Ctrl+Return: queue when the setting sends now, steer when it queues.
    public var alternate: StreamingSendBehavior {
        self == .queue ? .steer : .queue
    }

    /// What a send with this behavior does: steering has no attachment channel, so a send with staged
    /// files queues them with its text instead of steering the text and leaving them behind.
    public func sending(withFiles: Bool) -> StreamingSendBehavior {
        self == .steer && withFiles ? .queue : self
    }

    public static func storedValue(_ rawValue: String) -> StreamingSendBehavior {
        StreamingSendBehavior(rawValue: rawValue) ?? .steer
    }
}

/// The hardware-keyboard key that sends the draft; the other of Return and ⌘Return inserts a newline.
public enum ComposerSendKey: String, CaseIterable, Identifiable, Sendable {
    case `return`
    case commandReturn

    public static let storageKey = "composerSendKey"
    public static let defaultValue: ComposerSendKey = .return

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .return:
            String(localized: "Return")
        case .commandReturn:
            String(localized: "⌘ Return")
        }
    }

    public static func storedValue(_ rawValue: String) -> ComposerSendKey {
        ComposerSendKey(rawValue: rawValue) ?? defaultValue
    }
}

public enum ComposerSTTProviderPreference: String, CaseIterable, Identifiable, Sendable {
    case serverFirst
    case onDeviceFirst
    case onDeviceOnly

    public static let storageKey = "composerSTTProviderPreference"
    public static let defaultValue: ComposerSTTProviderPreference = .serverFirst

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .serverFirst:
            String(localized: "Server first")
        case .onDeviceFirst:
            String(localized: "On-device first")
        case .onDeviceOnly:
            String(localized: "On-device only")
        }
    }

    public static func storedValue(_ rawValue: String) -> ComposerSTTProviderPreference {
        ComposerSTTProviderPreference(rawValue: rawValue) ?? defaultValue
    }
}

enum ComposerSTTProvider: Equatable {
    case server
    case onDevice
}

enum ComposerSTTProviderPolicy {
    static func orderedProviders(
        preference: ComposerSTTProviderPreference,
        serverConfigured: Bool,
        onDeviceSupported: Bool
    ) -> [ComposerSTTProvider] {
        switch preference {
        case .serverFirst:
            return compactProviders(
                (.server, serverConfigured),
                (.onDevice, onDeviceSupported)
            )
        case .onDeviceFirst:
            return compactProviders(
                (.onDevice, onDeviceSupported),
                (.server, serverConfigured)
            )
        case .onDeviceOnly:
            return compactProviders((.onDevice, onDeviceSupported))
        }
    }

    static func fallbackProvider(
        after failedProvider: ComposerSTTProvider,
        preference: ComposerSTTProviderPreference,
        serverConfigured: Bool,
        onDeviceSupported: Bool
    ) -> ComposerSTTProvider? {
        let providers = orderedProviders(
            preference: preference,
            serverConfigured: serverConfigured,
            onDeviceSupported: onDeviceSupported
        )
        guard let failedIndex = providers.firstIndex(of: failedProvider) else {
            return nil
        }

        let fallbackIndex = providers.index(after: failedIndex)
        guard fallbackIndex < providers.endIndex else {
            return nil
        }
        return providers[fallbackIndex]
    }

    private static func compactProviders(
        _ candidates: (ComposerSTTProvider, Bool)...
    ) -> [ComposerSTTProvider] {
        candidates.compactMap { provider, isAvailable in
            isAvailable ? provider : nil
        }
    }
}

/// Picks the on-device dictation locale (TAL-862). A device region with no speech model, such as English
/// (Pakistan), falls back to the user's other languages, then `en-US`.
public enum ComposerSpeechLocaleResolver {
    public static func resolve(current: Locale, preferredLanguages: [String], supported: Set<Locale>) -> Locale? {
        let candidates = [current.identifier] + preferredLanguages.prefix(3) + ["en-US"]
        let supported = supported.sorted { $0.identifier < $1.identifier }.map { ($0, Subtags($0.identifier)) }
        for candidate in candidates.map(Subtags.init) {
            if let exact = supported.first(where: { $0.1.normalized == candidate.normalized }) {
                return exact.0
            }
            if let sameRegion = supported.first(where: {
                $0.1.language == candidate.language && $0.1.region == candidate.region && $0.1.variants.isEmpty
            }) {
                return sameRegion.0
            }
        }
        return nil
    }

    /// `zh-Hans-CN` → language `zh`, region `cn`; the script is ignored and anything after the region is a variant.
    private struct Subtags {
        let normalized: String
        let language: String
        let region: String?
        let variants: [Substring]

        init(_ identifier: String) {
            let base = identifier.split(separator: "@", maxSplits: 1).first.map(String.init) ?? identifier
            normalized = base.replacingOccurrences(of: "_", with: "-").lowercased()
            var parts = normalized.split(separator: "-")[...]
            language = parts.popFirst().map(String.init) ?? ""
            if let script = parts.first, script.count == 4, script.allSatisfy(\.isLetter) {
                parts = parts.dropFirst()
            }
            if let region = parts.first,
               (region.count == 2 && region.allSatisfy(\.isLetter)) || (region.count == 3 && region.allSatisfy(\.isNumber)) {
                self.region = String(region)
                parts = parts.dropFirst()
            } else {
                self.region = nil
            }
            variants = Array(parts)
        }
    }
}
