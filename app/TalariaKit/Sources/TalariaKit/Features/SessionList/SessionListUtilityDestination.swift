import Foundation

public enum SessionListUtilityDestination: Hashable, Identifiable, Sendable {
    /// Optional category to open when Settings appears. "Manage Servers"
    /// passes `.servers`, while a plain Settings action passes `nil` (#283).
    case settings(SettingsScrollAnchor?)
    /// A widget link or pinned row: one quota account's page, pushed once above the current root.
    case providers(String)
    case providerQuotaWidgetSettings
    case tasks
    case taskHistory(UpdateNotificationDestination.TaskHistory)
    case kanban
    case skills
    case memory
    case insights
    /// Archived sessions screen (issue #17), also reachable from Settings.
    case archived
    case scheduled
    case webhook
    /// TAL-3122: the chats of one other collapsible sidebar group, by its `sidebar_groups` kind and caption.
    case sessionGroup(kind: String, title: String)
    /// TAL-1966: the Decisions list, and one review pushed once above the current root (its push alert).
    case decisions
    case decisionReview(String)
    /// TAL-2327: one Kanban card (on a board, else the current one) pushed once above the current root, from a transcript row.
    case kanbanCard(id: String, board: String?)

    public var id: Self { self }

    /// The page a collapsible sidebar group's View all opens; Scheduled and Webhook keep their own (TAL-3122).
    public static func groupedSessions(kind: String, title: String) -> Self {
        switch kind {
        case "scheduled": .scheduled
        case "webhook": .webhook
        default: .sessionGroup(kind: kind, title: title)
        }
    }

    /// Archived, scheduled and webhook are lists of chats; the rest are app sections.
    public var listsSessions: Bool {
        switch self {
        case .archived, .scheduled, .webhook, .sessionGroup:
            return true
        default:
            return false
        }
    }
}
