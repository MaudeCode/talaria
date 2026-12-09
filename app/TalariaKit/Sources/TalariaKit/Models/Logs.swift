import Foundation

/// The raw tail remains independent of the server's optional classified entries.
public struct LogsResponse: Decodable, Equatable, Sendable {
    @Default<DefaultEmpty<[String]>> public private(set) var lines: [String]
    public let totalBytes: Double?
    public let mtime: Double?
    public let truncated: Bool?
    public let hint: String?
    public let files: [File]?

    public struct File: Decodable, Equatable, Identifiable, Sendable {
        public let id: String
    }
}
