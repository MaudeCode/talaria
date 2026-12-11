import Foundation

public enum SessionNavigationDestination: Hashable, Identifiable, Sendable {
    case session(SessionSummary)
    case newChat(PendingNewChatRoute)
    case utility(SessionListUtilityDestination)

    public var id: Self { self }

    public var selectedSessionID: String? {
        guard case .session(let session) = self else { return nil }
        return session.sessionId
    }

    /// Scheduled and webhook lists show the session list's own rows, so the list keeps polling
    /// while they are on screen (TAL-434).
    public var showsSessionListRows: Bool {
        switch self {
        case .utility(.scheduled), .utility(.webhook), .utility(.sessionGroup):
            return true
        default:
            return false
        }
    }
}

public struct SessionNavigationState: Equatable, Sendable {
    public private(set) var destination: SessionNavigationDestination? {
        // The chat a destination opens reports its own Files inspector and companion page when it appears.
        didSet {
            displayedSessionID = nil
            launchRestoreResolved = true
            filesInspectorPresented = false
            chatShowsFilesInspector = false
            chatShowsCompanionPage = false
            companionPageIsSuspended = false
            secondarySession = nil
        }
    }
    /// Explicit Files presentation for the current chat, cleared on navigation or layout dismissal.
    public var filesInspectorPresented = false
    /// Whether the open chat shows its Files inspector, which can hide the regular-width sidebar column to make room
    /// (TAL-1453).
    public var chatShowsFilesInspector = false
    /// Whether the open chat has a companion page to show beside it, which can hide the regular-width sidebar column
    /// to make room (TAL-1458).
    public var chatShowsCompanionPage = false
    /// Device-local split selection. A fold keeps it; replacing the chat root clears it.
    public private(set) var secondarySession: SessionSummary?
    public var secondarySessionID: String? { secondarySession?.sessionId }
    public var chatNeedsSecondaryPaneRoom: Bool { secondarySession != nil || chatShowsCompanionPage }

    public func canOpenBeside(_ session: SessionSummary) -> Bool {
        guard let primaryID = displayedSessionID ?? selectedSessionID,
              let secondaryID = Self.normalized(session.sessionId) else { return false }
        return primaryID != secondaryID
    }

    /// TAL-2389: the chat a sidebar row opens in a new window: any but those this window shows, and none on a device
    /// that shows one window.
    public func newWindowTarget(for session: SessionSummary, supportsMultipleWindows: Bool) -> OpenWindowTarget? {
        guard supportsMultipleWindows, let id = Self.normalized(session.sessionId),
              id != Self.normalized(displayedSessionID ?? selectedSessionID), id != Self.normalized(secondarySessionID)
        else { return nil }
        return .session(id)
    }

    public mutating func openBeside(_ session: SessionSummary) {
        guard canOpenBeside(session) else { return }
        startedOpens += 1
        secondarySession = session
        filesInspectorPresented = false
        chatShowsFilesInspector = false
    }

    public mutating func closeSecondaryChat() {
        startedOpens += 1
        secondarySession = nil
    }

    public mutating func makeSecondaryPrimary(replacing primary: SessionSummary) {
        guard let secondary = secondarySession, let primaryID = Self.normalized(primary.sessionId),
              primaryID == (displayedSessionID ?? selectedSessionID) else { return }
        select(secondary)
        secondarySession = primary
    }
    /// The sidebar column took the open chat's companion page's room; hiding the column brings the page back (TAL-1540).
    public var companionPageIsSuspended = false
    public private(set) var lastSelectedSessionID: String?
    /// The mounted chat reports itself, including a fork pushed above the root.
    public private(set) var displayedSessionID: String?

    public mutating func reportDisplayedSession(_ session: SessionSummary) {
        displayedSessionID = Self.normalized(session.sessionId)
        // Back from a fork can show the chat opened beside it as the primary; one chat never fills both panes.
        if let displayedSessionID, Self.normalized(secondarySessionID) == displayedSessionID { secondarySession = nil }
    }
    /// Consumed synchronously from local summaries before a launch root is displayed, including a cache miss.
    private var launchRestoreResolved = false
    public private(set) var rootRevision = 0
    /// Changes only when a chat root is replaced or cleared.
    public private(set) var chatRootRevision = 0
    public var selectedSectionSession: SessionSummary? {
        didSet {
            if selectedSectionSession?.sessionId != oldValue?.sessionId { filesInspectorPresented = false }
        }
    }
    /// The current root; the sidebar always remains the Chats panel.
    public private(set) var section = AppSection.chats {
        didSet {
            // Inner pages belong to their section root.
            guard section != oldValue else { return }
            selectedItem = nil
        }
    }
    /// The current section's pushed item, kept outside both layouts so folding preserves the path.
    public var selectedItem: SectionItem? {
        didSet {
            guard selectedItem != oldValue else { return }
            selectedSectionSession = nil
        }
    }
    private var newChatSessionID: String?
    private var deepLinkedSessionLoadID: String?
    private var startedOpens = 0

    /// Advances with every navigation and with every session open that starts
    /// resolving, so an open still loading or importing yields to anything newer —
    /// including a row tap whose own import has not landed yet (TAL-153).
    public var openRevision: Int {
        rootRevision + startedOpens
    }

    public init(lastSelectedSessionID: String? = nil) {
        self.lastSelectedSessionID = Self.normalized(lastSelectedSessionID)
    }

    public var selectedSessionID: String? {
        destination?.selectedSessionID ?? newChatSessionID
    }

    /// Selecting a chat replaces the root and clears its inner pages.
    public mutating func select(_ session: SessionSummary) {
        rootRevision += 1
        chatRootRevision += 1
        selectedSectionSession = nil
        newChatSessionID = nil
        destination = .session(session)
        section = .chats
        selectedItem = nil
        remember(session)
    }

    public mutating func select(_ route: PendingNewChatRoute) {
        rootRevision += 1
        chatRootRevision += 1
        selectedSectionSession = nil
        newChatSessionID = nil
        destination = .newChat(route)
        section = .chats
        selectedItem = nil
    }

    /// Entering a section replaces the root and clears its inner pages. A source route instead pushes its account
    /// above the current root, so Back returns there (TAL-1887).
    public mutating func select(_ utility: SessionListUtilityDestination) {
        let pushed: SectionItem? = switch utility {
        case .providers(let sourceID): .quotaSource(id: sourceID)
        case .decisionReview(let reviewID): .decisionReview(id: reviewID)
        case .kanbanCard(let id, let board): .kanbanCard(id: id, board: board)
        default: nil
        }
        if let pushed {
            rootRevision += 1
            filesInspectorPresented = false
            chatShowsFilesInspector = false
            selectedSectionSession = nil
            selectedItem = pushed
            return
        }
        guard let root = AppSection(utility) else { return }
        rootRevision += 1
        newChatSessionID = nil
        section = root
        if case .taskHistory(let history) = utility {
            destination = .utility(.tasks)
            selectedItem = .task(id: history.jobID, history: history)
        } else {
            destination = .utility(utility)
            selectedItem = nil
        }
        selectedSectionSession = nil
    }

    public mutating func pushSectionSession(_ session: SessionSummary) {
        rootRevision += 1
        selectedSectionSession = session
        remember(session)
    }

    public mutating func remember(_ session: SessionSummary) {
        guard let sessionID = Self.normalized(session.sessionId) else { return }
        lastSelectedSessionID = sessionID
        switch destination {
        case nil, .newChat: newChatSessionID = sessionID
        default: break
        }
    }

    /// Advances `rootRevision` like the `select` overloads: clearing the
    /// destination is a navigation the user chose, so work still resolving for the
    /// destination it replaces must not reinstate it.
    public mutating func clearDestination() {
        rootRevision += 1
        selectedSectionSession = nil
        chatRootRevision += 1
        destination = nil
        newChatSessionID = nil
        selectedItem = nil
        section = .chats
    }

    /// Starts a session open and returns the `openRevision` it stays current at.
    public mutating func beginOpen() -> Int {
        startedOpens += 1
        return openRevision
    }

    public mutating func beginDeepLinkedSessionLoad(id: String?) -> String? {
        guard deepLinkedSessionLoadID == nil,
              let sessionID = Self.normalized(id)
        else { return nil }

        deepLinkedSessionLoadID = sessionID
        return sessionID
    }

    public mutating func finishDeepLinkedSessionLoad(id: String?) {
        guard Self.normalized(id) == deepLinkedSessionLoadID else { return }
        deepLinkedSessionLoadID = nil
    }

    /// No root is open yet and a linked chat is waiting or loading, so the root shows that chat loading rather than
    /// New Chat (TAL-2564). A failed link clears both and leaves New Chat.
    public func awaitsLinkedSession(pendingID: String?) -> Bool {
        destination == nil && (deepLinkedSessionLoadID != nil || Self.normalized(pendingID) != nil)
    }

    /// Consumes the launch-only restore decision from local summaries. A miss or an explicit route settles it too;
    /// later network rows must never replace the root already on screen. The caller installs a hit synchronously.
    public mutating func sessionToRestore(
        from sessions: [SessionSummary],
        allowsAutomaticRestore: Bool = true,
        clearsMissingSelection: Bool = true,
        pendingDeepLinkedSessionID: String? = nil
    ) -> SessionSummary? {
        guard !launchRestoreResolved else { return nil }
        launchRestoreResolved = true
        guard allowsAutomaticRestore,
              destination == nil,
              startedOpens == 0,
              deepLinkedSessionLoadID == nil,
              Self.normalized(pendingDeepLinkedSessionID) == nil,
              let lastSelectedSessionID
        else { return nil }

        guard let session = sessions.first(where: {
            Self.normalized($0.sessionId) == lastSelectedSessionID
        }) else {
            if clearsMissingSelection {
                self.lastSelectedSessionID = nil
            }
            return nil
        }

        return session
    }

    /// Removes displayed chats and clears a matching restoration target without changing unrelated pages.
    public mutating func remove(sessionID: String?) {
        guard let sessionID = Self.normalized(sessionID) else { return }

        if secondarySessionID == sessionID { secondarySession = nil }
        if selectedSectionSession?.sessionId == sessionID {
            rootRevision += 1
            selectedSectionSession = nil
        }
        if (destination?.selectedSessionID == sessionID || newChatSessionID == sessionID),
           displayedSessionID == nil || displayedSessionID == sessionID {
            rootRevision += 1
            chatRootRevision += 1
            destination = nil
            section = .chats
            newChatSessionID = nil
        }

        if lastSelectedSessionID == sessionID {
            lastSelectedSessionID = nil
        }
    }

    /// A refused write restores its root only while the user has stayed on the optimistic replacement.
    public mutating func restoreAfterRemoval(_ previous: Self, ifUnchangedAt revision: Int) {
        guard openRevision == revision else { return }
        // Removing a remembered chat only changes launch restoration, never the page above it.
        if rootRevision == previous.rootRevision, chatRootRevision == previous.chatRootRevision {
            lastSelectedSessionID = previous.lastSelectedSessionID
            secondarySession = previous.secondarySession
            return
        }
        guard selectedSessionID == nil, selectedSectionSession == nil else { return }
        var restored = previous
        restored.rootRevision = rootRevision + 1
        restored.chatRootRevision = chatRootRevision + 1
        restored.startedOpens = startedOpens
        self = restored
    }

    private static func normalized(_ sessionID: String?) -> String? {
        guard let sessionID else { return nil }
        let trimmed = sessionID.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

public enum SessionNavigationPersistence {
    private static let keyPrefix = "sessionNavigation.lastSelectedSessionID."

    public static func key(for server: URL) -> String {
        keyPrefix + server.absoluteString
    }

    public static func load(for server: URL, defaults: UserDefaults = .standard) -> String? {
        defaults.string(forKey: key(for: server))
    }

    public static func save(_ sessionID: String?, for server: URL, defaults: UserDefaults = .standard) {
        let key = key(for: server)
        if let sessionID {
            defaults.set(sessionID, forKey: key)
        } else {
            defaults.removeObject(forKey: key)
        }
    }

    /// One window's chat on each server, kept in its scene state so the system restores every window's own chat
    /// (TAL-2387). The app-wide key above stays the fallback for a window the system has no state for.
    public struct WindowSelections: RawRepresentable, Equatable, Sendable {
        private struct Stored: Codable, Equatable {
            /// Session ID by server; an empty string is New Chat.
            var sessionIDs: [String: String] = [:]
            /// nil until decided; an empty string shares the app's New Chat draft.
            var newChatDraftWindow: String?
        }

        private var stored = Stored()

        public init() {}

        public init?(rawValue: String) {
            guard let decoded = try? JSONDecoder().decode(Stored.self, from: Data(rawValue.utf8)) else { return nil }
            stored = decoded
        }

        public var rawValue: String {
            (try? JSONEncoder().encode(stored)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        }

        public mutating func save(_ sessionID: String?, for server: URL) {
            stored.sessionIDs[server.absoluteString] = sessionID ?? ""
        }

        /// The window's New Chat draft identity for `ChatDraftKey.newChat(server:window:)`: the one it kept, else
        /// `proposed`. nil shares the app's New Chat draft.
        public func newChatDraftWindow(proposed: String?) -> String? {
            guard let kept = stored.newChatDraftWindow else { return proposed }
            return kept.isEmpty ? nil : kept
        }

        /// Keeps the first decision, so a window's New Chat draft survives relaunch under the same identity.
        public mutating func keepNewChatDraftWindow(_ window: String?) {
            guard stored.newChatDraftWindow == nil else { return }
            stored.newChatDraftWindow = window ?? ""
        }

        public func restoredSessionID(
            for server: URL, hasOtherWindows: Bool, defaults: UserDefaults = .standard
        ) -> String? {
            if let own = stored.sessionIDs[server.absoluteString] { return own.isEmpty ? nil : own }
            return hasOtherWindows ? nil : SessionNavigationPersistence.load(for: server, defaults: defaults)
        }
    }
}
