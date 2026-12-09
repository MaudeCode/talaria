import Foundation

/// The active profile's static fallback verdicts, in the server's chain order.
public struct FallbackCheckResponse: Decodable, Sendable {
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
}
