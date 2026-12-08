public import Foundation

public enum KanbanCompatibilityState: Equatable, Sendable {
    case idle
    case checking
    case compatible
    case authenticationRequired
    case networkUnavailable
    case serverUnavailable
    case incompatibleContract
}

public enum KanbanDispatchMode: Equatable, Sendable {
    case preview
    case run
}

public enum KanbanDispatchPhase: Equatable, Sendable {
    case submitting
    case reconciling
    case succeeded
    case refused
    case failed
    case outcomeUncertain
    case boardUnavailable

    public var isInFlight: Bool { self == .submitting || self == .reconciling }

    public var statusTitle: String.LocalizationValue {
        switch self {
        case .submitting: "Running Dispatcher..."
        case .reconciling: "Checking Result"
        case .succeeded: "Done"
        case .refused, .failed: "Failed"
        case .outcomeUncertain: "Outcome Uncertain"
        case .boardUnavailable: "Unavailable"
        }
    }
}

public struct KanbanDispatchState: Equatable, Sendable {
    public let mode: KanbanDispatchMode
    let boardSlug: String
    public let phase: KanbanDispatchPhase
    public let result: KanbanDispatchResult?
    public let completedAt: Date?
    let boardActivityGeneration: Int
    public let canAcknowledgeUncertainOutcome: Bool

    public init(
        mode: KanbanDispatchMode,
        boardSlug: String,
        phase: KanbanDispatchPhase,
        result: KanbanDispatchResult?,
        completedAt: Date?,
        boardActivityGeneration: Int,
        canAcknowledgeUncertainOutcome: Bool = false
    ) {
        self.mode = mode
        self.boardSlug = boardSlug
        self.phase = phase
        self.result = result
        self.completedAt = completedAt
        self.boardActivityGeneration = boardActivityGeneration
        self.canAcknowledgeUncertainOutcome = canAcknowledgeUncertainOutcome
    }
}

public enum KanbanDispatchAccessibility: Sendable {
    public static func summary(_ state: KanbanDispatchState, isStale: Bool) -> String {
        var parts = [
            state.mode == .preview
                ? String(localized: "Preview Dispatch")
                : String(localized: "Run Dispatcher"),
            String(localized: state.phase.statusTitle)
        ]
        if isStale {
            parts.append(
                String(localized: "This Preview is stale. Run Preview Dispatch again before relying on it.")
            )
        }
        if let result = state.result {
            parts.append(contentsOf: [
                metric("Spawned", result.spawned),
                metric("Promoted", result.promoted),
                metric("Reclaimed", result.reclaimed),
                metric("Skipped—No Assignee", result.skippedUnassigned),
                metric("Skipped—Unknown Profile", result.skippedNonspawnable),
                metric("Auto-blocked", result.autoBlocked),
                metric("Timed Out", result.timedOut),
                metric("Crashed", result.crashed)
            ])
        }
        switch state.phase {
        case .refused:
            parts.append(
                String(localized: "The server refused this Dispatcher request. Talaria did not retry it.")
            )
        case .outcomeUncertain:
            parts.append(
                String(localized: "Talaria refreshed the Board, but cannot prove whether workers started. Review the current Board before running Dispatcher again.")
            )
        case .boardUnavailable:
            parts.append(String(localized: "This Board no longer exists. Choose another Board."))
        case .submitting, .reconciling, .succeeded, .failed:
            break
        }
        return parts.joined(separator: ", ")
    }

    private static func metric(_ label: String.LocalizationValue, _ count: Int?) -> String {
        "\(String(localized: label)): \(count.map(String.init) ?? String(localized: "Unknown"))"
    }
}

public enum KanbanDispatchCopy {
    public static var runConfirmation: String {
        String.localizedStringWithFormat(
            String(localized: "This may start up to %lld workers and consume API budget."),
            KanbanDispatchRequest.maximum
        )
    }
}

public enum KanbanDispatcherAvailability: Equatable, Sendable {
    case available
    case busy
    case outcomeUncertain
    case offline
    case incompatible
    case readOnly
    case refreshing
    case refreshFailed
}

public enum KanbanBoardCollectionExpectation: Sendable {
    case boardMutation(generation: Int)
    case dispatch(generation: Int, board: String, mode: KanbanDispatchMode)
}

public enum KanbanCardMutationPhase: Equatable, Sendable {
    case updating
    case checkingResult
    case succeeded
    case failed
    case outcomeUncertain

    public var isInFlight: Bool { self == .updating || self == .checkingResult }
}

public enum KanbanCardMutationKind: Equatable, Sendable {
    case status(String)
    case block(String?)
    case unblock
    case addPrerequisite(String)
    case removePrerequisite(String)
    case archive(previousStatus: String)
    case undoArchive(status: String)
}

public struct KanbanCardMutationState: Equatable, Sendable {
    public let kind: KanbanCardMutationKind
    public let phase: KanbanCardMutationPhase
}

public struct KanbanArchiveUndo: Equatable, Sendable {
    public let cardID: String
    public let cardTitle: String
    let previousStatus: String
    let expiresAt: Date
    public let card: KanbanCard
}

public enum KanbanBulkActionPhase: Equatable, Sendable {
    case submitting
    case reconciling
}

public enum KanbanBoardMutationKind: Equatable, Sendable {
    case create(slug: String)
    case edit(slug: String)
    case archive(slug: String)
    case makeActive(slug: String)

    public var slug: String {
        switch self {
        case let .create(slug), let .edit(slug), let .archive(slug), let .makeActive(slug):
            slug
        }
    }
}

public struct KanbanBoardMutationState: Equatable, Sendable {
    public let kind: KanbanBoardMutationKind
    public let phase: KanbanCardMutationPhase
}

public struct KanbanBoardSelectionNotice: Equatable, Sendable {
    public let boardName: String
}

public enum KanbanBulkMemberOutcome: Equatable, Sendable {
    case succeeded
    case failed
    case outcomeUncertain
}

public struct KanbanBulkMemberResult: Equatable, Sendable, Identifiable {
    let cardID: String
    public let cardTitle: String
    public let outcome: KanbanBulkMemberOutcome

    public var id: String { cardID }
}

public struct KanbanBulkActionSummary: Equatable, Sendable {
    public let action: KanbanBulkAction
    public let members: [KanbanBulkMemberResult]

    public var succeededCount: Int { members.count { $0.outcome == .succeeded } }
    public var failedCount: Int { members.count { $0.outcome == .failed } }
    public var uncertainCount: Int { members.count { $0.outcome == .outcomeUncertain } }
    var failedCardIDs: Set<String> {
        Set(members.lazy.filter { $0.outcome == .failed }.map(\.cardID))
    }
    public var needsAttention: [KanbanBulkMemberResult] {
        members.filter { $0.outcome != .succeeded }
    }
}

public enum KanbanBulkActionsAvailability: Equatable, Sendable {
    case available
    case noSelection
    case offline
    case incompatible
    case readOnly
    case refreshing
    case boardBusy
    case invalidSelection
    case unknownStatus
}

struct KanbanPendingDependencyChange {
    let prerequisiteID: String
    let isAdding: Bool
}

public struct KanbanLiveUpdateTiming: Sendable {
    let coalescingDelay: Duration
    let reconnectDelays: [Duration]
    let pollingInterval: Duration
    let failuresBeforePolling: Int

    public static let production = KanbanLiveUpdateTiming(
        coalescingDelay: .milliseconds(300),
        reconnectDelays: [.seconds(1), .seconds(2), .seconds(4)],
        pollingInterval: .seconds(30),
        failuresBeforePolling: 3
    )
}
