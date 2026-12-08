import Foundation

public enum KanbanStaleness: Equatable, Sendable {
    case none
    case warning
    case critical
}

/// Retains an unknown server Status rather than turning it into a decoding
/// failure. Future mutation slices can use `isSupported` to keep it read-only.
public struct KanbanStatus: Equatable, Hashable, Sendable {
    public let rawValue: String

    init(rawValue: String) {
        self.rawValue = rawValue
    }

    public var isSupported: Bool {
        ["triage", "todo", "blocked", "ready", "running", "done", "archived"].contains(rawValue.lowercased())
    }
}

public enum KanbanContractViolation: Error, Equatable, LocalizedError, Sendable {
    case missingConfigurationColumns
    case missingCurrentBoard
    case missingBoardIdentity
    case missingBoardSnapshot
    case missingColumnStatus
    case missingCardIdentity
    case missingCardStatus

    public var errorDescription: String? {
        String(localized: "This server's Kanban response is incompatible with Talaria.")
    }
}

public enum KanbanResponseError: Error, Equatable, LocalizedError, Sendable {
    case nonJSONContentType

    public var errorDescription: String? {
        String(localized: "This server's Kanban response is incompatible with Talaria.")
    }
}

/// Rejects a Board response missing what the Board screen needs; anything else the server sends is shown as is.
public enum KanbanBoardValidator {
    public static func validate(
        configuration: KanbanConfiguration,
        boardsResponse: KanbanBoardsResponse,
        boardSlug: String,
        snapshot: KanbanBoardSnapshot
    ) throws {
        _ = try nonEmptyValues(configuration.columns, missing: .missingConfigurationColumns)
        let selectedBoardSlug = try nonEmpty(boardSlug, missing: .missingBoardIdentity)
        guard (boardsResponse.boards ?? []).contains(where: { normalized($0.slug) == selectedBoardSlug }) else {
            throw KanbanContractViolation.missingBoardIdentity
        }
        guard snapshot.changed == true, let columns = snapshot.columns, !columns.isEmpty else {
            throw KanbanContractViolation.missingBoardSnapshot
        }
        for column in columns {
            _ = try nonEmpty(column.name, missing: .missingColumnStatus)
            for card in column.cards ?? [] {
                _ = try nonEmpty(card.cardID, missing: .missingCardIdentity)
                _ = try nonEmpty(card.status?.rawValue, missing: .missingCardStatus)
            }
        }
    }

    private static func nonEmptyValues(
        _ values: [String]?,
        missing: KanbanContractViolation
    ) throws -> Set<String> {
        let normalizedValues = Set((values ?? []).compactMap(normalized))
        guard !normalizedValues.isEmpty else { throw missing }
        return normalizedValues
    }

    private static func nonEmpty(_ value: String?, missing: KanbanContractViolation) throws -> String {
        guard let normalized = normalized(value) else { throw missing }
        return normalized
    }

    private static func normalized(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
