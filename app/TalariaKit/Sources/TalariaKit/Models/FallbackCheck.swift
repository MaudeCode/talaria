import Foundation

/// The active profile's static fallback verdicts, in the server's chain order.
public struct FallbackCheckResponse: Decodable, Sendable {
    public let available: Bool?
    public let entries: [Entry]

    public struct Entry: Decodable, Sendable {
        public let position: Int
        public let provider: String
        public let providerLabel: String
        public let model: String
        public let configured: Bool
        public let authReady: Bool
        public let status: String
        public let error: String?
    }

    static let unsupported = Self(available: nil, entries: [])

    private enum CodingKeys: String, CodingKey { case available, entries }

    private init(available: Bool?, entries: [Entry]) {
        self.available = available
        self.entries = entries
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        available = try container.decodeIfPresent(Bool.self, forKey: .available)
        entries = available == true ? try container.decode([Entry].self, forKey: .entries) : []
    }
}
