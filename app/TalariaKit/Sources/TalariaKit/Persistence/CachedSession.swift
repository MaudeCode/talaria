import Foundation
import SwiftData

enum CachePolicy {
    static let ttl: TimeInterval = 7 * 24 * 60 * 60
    static let maxMessages = 5_000
    static let maintenanceInterval: TimeInterval = 60
}

@Model
public final class CachedSession {
    @Attribute(.unique) var cacheKey: String
    var serverURLString: String
    var sessionID: String
    /// The server's row as JSON (TAL-2959), without the live-only fields `cachedRow` clears. Nil on a row an
    /// older build wrote, which stays hidden until the next list load rewrites it.
    var summaryData: Data?
    /// The row's place in the server's latest list, so a cached paint keeps the server's order
    /// (TAL-437). Optional so the unversioned store opens without a migration.
    var listPosition: Int?
    /// The detail's `branched_from` (TAL-454), which list rows never carry, so `apply` leaves it alone.
    /// Optional so the unversioned store opens without a migration.
    var branchedFromSessionID: String?
    var branchedFromTitle: String?
    /// Metadata-only rows never add a session to the server-owned list.
    var transcriptOnly: Bool?
    /// Last server-selected run presentation, retained for offline display.
    var runStatusData: Data?
    /// The detail's `owner_attachment` (TAL-1043), which list rows never carry, retained for offline display.
    var ownerAttachmentData: Data?
    /// The detail's `execution_mode` (TAL-1045), retained for offline display.
    var executionModeData: Data?
    /// The complete recent server page, stored atomically with its message rows. Nil marks a legacy/incomplete cache.
    var recentMessagesOffset: Int?
    var recentMessagesTruncated: Bool?
    var recentMessagesCount: Int?
    var recentMessagesExpiresAt: Date?
    var cachedAt: Date
    var expiresAt: Date

    init(serverURLString: String, session: SessionSummary, cachedAt: Date = Date()) {
        let sessionID = session.sessionId ?? session.id
        self.cacheKey = Self.cacheKey(serverURLString: serverURLString, sessionID: sessionID)
        self.serverURLString = serverURLString
        self.sessionID = sessionID
        self.cachedAt = cachedAt
        self.expiresAt = cachedAt.addingTimeInterval(CachePolicy.ttl)
        apply(session, cachedAt: cachedAt)
    }

    static func cacheKey(serverURLString: String, sessionID: String) -> String {
        "\(serverURLString)|session|\(sessionID)"
    }

    /// The cached row; nil when an older build wrote it or its JSON no longer decodes.
    var summary: SessionSummary? {
        summaryData.flatMap { try? JSONDecoder.cachedSessionSummary.decode(SessionSummary.self, from: $0) }
    }

    func apply(_ session: SessionSummary, cachedAt: Date = Date()) {
        var row = CacheRowWriter(row: self, decoder: .cachedSessionSummary)
        row.set(\.transcriptOnly, false)
        row.setJSON(\.summaryData, session.cachedRow)
        row.renew(cachedAt: \.cachedAt, expiresAt: \.expiresAt, at: cachedAt)
    }
}

extension CodingUserInfoKey {
    /// Marks a decode of the offline cache's own `SessionSummary` JSON.
    static let cachedSessionSummary = CodingUserInfoKey(rawValue: "talaria.cachedSessionSummary")!
}

extension JSONDecoder {
    static var cachedSessionSummary: JSONDecoder {
        let decoder = JSONDecoder()
        decoder.userInfo[.cachedSessionSummary] = true
        return decoder
    }
}

extension SessionSummary {
    /// The row as the offline cache keeps it: live state and search hits stay out of a cached paint.
    var cachedRow: SessionSummary {
        var row = self
        row.searchTitle = nil
        // Pairs with the live catalog only (TAL-301).
        row.modelOptionID = nil
        row.projectName = nil
        row.matchType = nil
        row.matchPreview = nil
        // A prompt waiting on the user is live state; a cached row shows none (TAL-760).
        row.attention = nil
        return row
    }
}
