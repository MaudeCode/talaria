public import Foundation
public import SwiftUI

extension Notification.Name {
    /// Posted once each time the app comes back from the background (TAL-435).
    public static let talariaReturnedToForeground = Notification.Name("talariaReturnedToForeground")
    /// TAL-2845: posted after each write the server accepted. The object is the server URL; a screen that summarises
    /// state another screen edits, such as the Settings root beside an open page, rereads it.
    public static let talariaServerWriteCompleted = Notification.Name("talariaServerWriteCompleted")
    /// Posted for each change the server announces on `/api/sessions/events` (TAL-434). The object
    /// is the server URL; `userInfo[SessionsChange.userInfoKey]` holds the `SessionsChange`.
    public static let talariaSessionsChanged = Notification.Name("talariaSessionsChanged")
    /// Local optimistic removals and rollbacks. The object is the owning SessionListViewModel;
    /// userInfo[SessionListViewModel.removalSessionIDsKey] contains the currently removed IDs.
    public static let talariaSessionRemovalsChanged = Notification.Name("talariaSessionRemovalsChanged")
    /// TAL-1965: a decision review changed on the server, from its session's `decision_review` event. The object is the
    /// `DecisionReviewEvent`; the review's transcript card and open screen reread it.
    public static let talariaDecisionReviewChanged = Notification.Name("talariaDecisionReviewChanged")
    /// TAL-1967: a proposal changed on the server, from its session's `proposal` event. The object is the `ProposalEvent`;
    /// the proposal's transcript card rereads it.
    public static let talariaProposalChanged = Notification.Name("talariaProposalChanged")
    /// TAL-3122: Settings › Navigation changed an outside source's sidebar display mode. The object is the server URL;
    /// `userInfo[SidebarSourceDisplayChange.userInfoKey]` holds the `SidebarSourceDisplayChange`.
    public static let talariaSidebarSourceDisplayChanged = Notification.Name("talariaSidebarSourceDisplayChanged")
}

/// TAL-3122: one sidebar display choice, posted when the user makes it and again once its write settles.
public struct SidebarSourceDisplayChange: Equatable, Sendable {
    public let sourceID: String
    public let mode: SidebarSourceDisplayMode
    /// The source's label, captioning a group the list shows before the server lists it.
    public let title: String
    /// The write finished, accepted or refused: the list's next read is the server's answer.
    public let settled: Bool
    /// The one write both of its notices belong to, so a choice settles only with its own write.
    public var writeID = UUID()

    public static let userInfoKey = "sidebarSourceDisplayChange"
}

/// A change the server announced, or a resync after the subscription reconnected and may have
/// missed some.
public enum SessionsChange: Equatable, Sendable {
    case resync
    /// The server coalesces bursts, so `reason` is the latest one and `sessionID` is dropped when
    /// the merged events disagree: treat both as hints.
    case changed(reason: String?, sessionID: String?, source: String? = nil)

    public static let userInfoKey = "change"
}

/// Which announced changes refresh a screen.
public enum SessionsChangeTrigger: Equatable, Sendable {
    /// Any change to the session list: new, renamed, archived, deleted, a run starting or ending.
    case anyChange
    /// A run ended, so the files, memory, skills or usage it touched may have changed.
    case runEnded
    /// A cron run ended. Scheduled runs announce nothing, so pair this with polling.
    case cronRun
    /// Something that can change one chat's transcript or run state.
    case session(String)

    public func matches(_ change: SessionsChange) -> Bool {
        guard case let .changed(reason, sessionID, _) = change else { return true }
        switch self {
        case .anyChange:
            return true
        case .runEnded:
            return reason.map(Self.runEndReasons.contains) ?? true
        case .cronRun:
            return reason == "cron_complete"
        case .session(let id):
            if let sessionID { return sessionID == id }
            return reason.map { !Self.listOnlyReasons.contains($0) } ?? true
        }
    }

    private static let runEndReasons: Set<String> = ["session_done", "session_error", "session_cancel", "cron_complete"]
    /// Changes that never touch an open chat's transcript or run.
    private static let listOnlyReasons: Set<String> = [
        "attention_pending", "attention_resolved", "project_create", "project_rename", "project_delete",
        "session_pin", "session_move", "session_share_create", "session_share_revoke", "session_import",
        "cron_complete"
    ]
}

/// Tells a real return from the background apart from an `.inactive` blip such as Control Center
/// or the notification shade. iOS goes `.background` → `.inactive` → `.active`, so the return is
/// the first `.active` after a `.background`.
public struct ForegroundReturnDetector: Sendable {
    /// What an `.active` phase starts in the app-wide pass (TAL-2387).
    public enum Activation: Equatable, Sendable {
        /// The process's first activation, however many windows it restores.
        case launch
        /// A later activation; `returned` when it follows the background.
        case foreground(returned: Bool)
    }

    private var wasInBackground = false
    private var hasLaunched = false

    public init() {}

    /// Feeds the app's aggregate scene phase, which stays active while any window is: the launch pass once per
    /// process, then one foreground pass per activation, so neither repeats per window.
    public mutating func activation(on phase: ScenePhase) -> Activation? {
        let returned = didReturnToForeground(on: phase)
        guard phase == .active else { return nil }
        defer { hasLaunched = true }
        return hasLaunched ? .foreground(returned: returned) : .launch
    }

    /// Feeds each scene phase; true exactly once per return from the background.
    public mutating func didReturnToForeground(on phase: ScenePhase) -> Bool {
        switch phase {
        case .background:
            wasInBackground = true
            return false
        case .active:
            defer { wasInBackground = false }
            return wasInBackground
        default:
            return false
        }
    }
}
