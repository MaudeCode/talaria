import Foundation
import Observation
import SwiftData
import SwiftUI

/// The sidebar's rows split into the ordinary list and its expandable groups (TAL-482, TAL-3122): the server's
/// collapsible `sidebar_groups`, or Scheduled and Webhook on an older server.
public struct SessionSidebarSections: Equatable, Sendable {
    public let ordinary: [SessionSummary]
    public let groups: [CollapsibleSessionGroup]

    /// The group of `kind`, or an empty one when the list has none.
    public subscript(kind: String) -> CollapsibleSessionGroup {
        groups.first { $0.kind == kind } ?? CollapsibleSessionGroup(kind: kind, title: kind, sessions: [], totalCount: 0)
    }
}

/// One expandable sidebar group: its rows, and its server total, which can exceed them (TAL-482).
public struct CollapsibleSessionGroup: Equatable, Identifiable, Sendable {
    public let kind: String
    public let title: String
    public let sessions: [SessionSummary]
    public let totalCount: Int
    /// More sessions exist than the server lists, so the count reads "200+".
    public var countIsPartial = false

    public var id: String { kind }

    public func showsDisclosure(isSearchActive: Bool) -> Bool {
        totalCount > 0 && (!isSearchActive || !sessions.isEmpty)
    }
}

public enum ActiveSessionStateRefreshResult: Equatable, Sendable {
    case unchanged
    case reloaded
    case failed
}

@MainActor
@Observable
public final class SessionListViewModel {
    public private(set) var sessions: [SessionSummary] = [] {
        didSet {
            invalidateSessionPresentation()
        }
    }
    /// The live streams the user stopped from a run card (TAL-1460). Their rows show the run stopped until the server's
    /// rows stop listing the stream as live.
    private(set) var stoppedStreamIDs: Set<String> = []
    public private(set) var isLoading = false
    public private(set) var isCreatingSession = false
    public var isCreatingProject: Bool { pendingChanges["project:new"].map { !$0.requiresRefresh } ?? false }
    public private(set) var isLoadingProjects = false
    public var isDeletingProject: Bool { pendingChanges.contains { $0.key.hasPrefix("project:") && $0.value.title == nil } }
    public var isRenamingSession: Bool { pendingChanges.contains { $0.key.hasPrefix("session:") && $0.value.title != nil } }
    public var isRenamingProject: Bool { pendingChanges.contains { $0.key.hasPrefix("project:") && $0.key != "project:new" && $0.value.title != nil } }
    public var isMovingSession: Bool { pendingChanges.values.contains { $0.isMoving } }
    /// Why the rows are saved ones rather than the server's (TAL-1195): what the Chats list says about them. nil while
    /// they are the server's, or the cold-launch paint.
    public private(set) var cachedDataReason: CacheFallbackReason?
    /// Every action gate reads this, never the reason, so the notice's wording cannot reopen a write.
    public var isViewingCachedData: Bool { cachedDataReason != nil }
    public private(set) var projects: [ProjectSummary] = []
    public private(set) var errorMessage: String?
    public private(set) var actionErrorMessage: String?
    private(set) var cacheErrorMessage: String?
    private(set) var searchErrorMessage: String?
    public private(set) var isSearchingRemoteSessions = false
    public private(set) var sessionLoadError: Error?
    public private(set) var lastError: Error?
    public private(set) var activeProfileName: String?
    public private(set) var activeProfileDisplayName: String?
    private(set) var activeProfileModel: String?
    private(set) var activeProfileProvider: String?
    public private(set) var profileOptions: [ProfileSummary] = []
    public private(set) var isSingleProfileMode = false
    public private(set) var isLoadingActiveProfile = false
    public private(set) var isSwitchingActiveProfile = false
    private(set) var switchingActiveProfileName: String?
    private(set) var activeProfileErrorMessage: String?
    private(set) var mutatingSessionIDs: Set<String> = []
    /// Select Chats (TAL-627): the picked rows, kept by ID so a list reload or a search
    /// change does not drop a selection the user can no longer see.
    public private(set) var isSelectingSessions = false
    public private(set) var selectedSessionsByID: [String: SessionSummary] = [:]
    public private(set) var isPerformingBulkAction = false
    /// Total archived sessions reported by the last successful list load
    /// (`archived_count`, issue #17). nil until a load succeeds or when an older
    /// server omits the field — the Archived entry stays hidden then.
    public private(set) var archivedCount: Int?
    /// Server totals for the automated-session groups from the last successful list
    /// load (TAL-482), kept in the response cache so the cached paint shows both groups.
    /// nil until then; the groups then show no total.
    public private(set) var automatedSessionCounts: AutomatedSessionCounts? {
        didSet { cachedSessionGroups = nil }
    }
    /// The Agent's session storage health from the last list load (TAL-830), kept in the response cache so a
    /// relaunch still explains an empty list. nil until then or from an older server.
    public private(set) var agentStorage: AgentStorage?
    /// The groups the last successful list load fills, in display order (`sidebar_groups`, TAL-1534). nil until
    /// then or from an older server; the sidebar then captions every group its rows carry.
    public private(set) var sidebarGroups: [SessionSidebarGroup]? {
        didSet { cachedSessionGroups = nil }
    }
    /// TAL-3122: whether the server decides which outside sources the list holds and how it groups them
    /// (`sidebar_sources`, TAL-3120). nil until known; false on an older server, whose rows the App's own switches filter.
    public private(set) var sourceDisplayIsServerDriven: Bool? {
        didSet { invalidateSessionPresentation() }
    }
    /// Source display choices made in Settings that the server's list has not answered yet (optimistic update with
    /// rollback): each regroups or hides its source's rows until a list read that started after its write settled.
    private var sourceDisplayOverrides: [String: SourceDisplayOverride] = [:] {
        didSet { invalidateSessionPresentation() }
    }
    /// Counts the list reads that answered a Settings source display choice; a remote search runs again on each, so
    /// its rows follow the server's new filtering once the choice gives way.
    public private(set) var answeredSourceDisplayChanges = 0
    /// The latest archive the Chats list still offers to undo (TAL-443). A second
    /// archive replaces it, so only the latest one is undoable.
    public private(set) var archiveUndo: SessionArchiveUndo?
    private var archiveUndoTask: Task<Void, Never>?
    private var archiveUndoOffers = 0

    /// The server's complete, ordered result for `activeRemoteSearch` (TAL-308);
    /// nil until it arrives, while the list shows local title matches.
    private(set) var remoteSearchResults: [SessionSummary]? {
        didSet { invalidateSessionPresentation() }
    }
    /// Server-redacted excerpts for the content matches in `remoteSearchResults`,
    /// keyed by session ID. Set and cleared together with the results so an
    /// excerpt never outlives the query that produced it.
    private(set) var remoteContentSearchPreviews: [String: String] = [:]
    private var activeRemoteSearch: RemoteSearchScope? {
        didSet { invalidateSessionPresentation() }
    }
    private var loadGeneration = 0
    /// Every full-list reload goes through here — the automatic tick,
    /// pull-to-refresh, the return refresh, the active-row monitor and the
    /// reloads below that follow a mutation — so exactly one owner serves them
    /// and no caller is left waiting on a reload nobody will run.
    private let refreshQueue = SessionListRefreshQueue<Bool>()
#if DEBUG
    /// Calls that await the server and then may write the cache, from entry until they return (TAL-1097).
    @ObservationIgnored private var cacheWorkCount = 0
#endif
    /// The profile reload gets its own queue for the same reason: a trigger
    /// arriving mid-request is coalesced into a follow-up instead of being
    /// dropped, since the request in flight may predate the change it reacts to.
    private let profileRefreshQueue = SessionListRefreshQueue<Void>()
    private var projectsGeneration = 0
    private var activeProfileGeneration = 0
    private var openGeneration = 0
    /// TAL-839: the opened external row's detail read, which its chat takes as its first transcript request, kept
    /// once it has answered until that chat takes it or a newer open replaces it.
    private var openVerification: (sessionID: String, task: Task<SessionResponse, Error>, isAnswered: Bool)?
    /// Counts local claims on list rows: a detail that refreshed an opened row, or a
    /// row the list inserted itself. A claim is stamped with the value at the moment
    /// it is made — not when its request began — so a list load that started while
    /// that request was still pending is treated as older.
    private var claimCount = 0
    public private(set) var pendingChanges: [String: PendingResourceChange] = [:] {
        didSet {
            invalidateSessionPresentation()
            // A fast response can begin and finish between SwiftUI frames; navigation must receive both changes.
            NotificationCenter.default.post(name: .talariaSessionRemovalsChanged, object: self,
                                            userInfo: [Self.removalSessionIDsKey: removingSessionIDs])
        }
    }
    public static let removalSessionIDsKey = "sessionIDs"
    public var removingSessionIDs: Set<String> {
        Set(pendingChanges.compactMap { key, change in
            guard change.removing, key.hasPrefix("session:") else { return nil }
            return String(key.dropFirst("session:".count))
        })
    }
    private var resourceGeneration = 0
    private var removedRows: [String: Int] = [:]
    private var refusedSessionRemovalIDs: Set<String> = []
    /// A refused fresh fork has no list row to restore from.
    public func shouldRestoreSessionAfterRemoval(_ sessionID: String) -> Bool {
        refusedSessionRemovalIDs.contains(sessionID) || sessions.contains { $0.sessionId == sessionID }
    }
    private var resourceCacheContext = UUID()
    private var resourceCacheVersions: [String: UUID] = [:]
    public func resourceCacheVersion(for id: String) -> UUID { resourceCacheVersions[id] ?? resourceCacheContext }

    private var metadataVersions: [String: Int] = [:]

    public func resourceMetadataVersion(for id: String) -> Int { metadataVersions[id] ?? 0 }
    public func confirmedTitle(for id: String) -> String? { sessions.first { $0.sessionId == id }?.title }
    private func resourceReadVersion(for id: String) -> (UUID, Int) {
        (resourceCacheVersion(for: id), resourceMetadataVersion(for: id))
    }

    public func pendingChange(for session: SessionSummary) -> PendingResourceChange? {
        session.sessionId.flatMap { pendingChanges["session:\($0)"] }
    }

    public func pendingChange(for project: ProjectSummary) -> PendingResourceChange? {
        project.projectId.flatMap { pendingChanges["project:\($0)"] }
    }

    /// Claimed rows, with the claim that made them, so a `/api/sessions` response
    /// that was already in flight cannot reinstate the stale metadata it captured
    /// or drop a row inserted after it was requested (TAL-176).
    private var claimedRows: [String: (session: SessionSummary, claim: Int, inserted: Bool)] = [:]

    private let client: APIClient
    private let sessionMutator: SessionMutator
    private let server: URL
    private let cacheGeneration: Int
    private let responseCache: ResponseCache?
    /// TAL-1479: the App's Needs you widget store; each list refresh also writes the server's waiting chats there.
    private let needsYouStore: NeedsYouSnapshotStore?
    private let archiveUndoLifetime: Duration
    /// Times the archive undo's lifetime.
    private let archiveUndoClock: any Clock<Duration>
    /// How long a chat archive stays undoable.
    public nonisolated static let defaultArchiveUndoLifetime: Duration = .seconds(5)

    public init(
        server: URL,
        client: APIClient? = nil,
        responseCache: ResponseCache? = nil,
        needsYouStore: NeedsYouSnapshotStore? = nil,
        archiveUndoLifetime: Duration = defaultArchiveUndoLifetime,
        archiveUndoClock: any Clock<Duration> = ContinuousClock()
    ) {
        self.server = server
        self.needsYouStore = needsYouStore
        self.archiveUndoLifetime = archiveUndoLifetime
        self.archiveUndoClock = archiveUndoClock
        cacheGeneration = ServerCacheGeneration.current(for: server)
        self.responseCache = responseCache
        let resolvedClient = client ?? APIClient(baseURL: server)
        self.client = resolvedClient
        self.sessionMutator = SessionMutator(client: resolvedClient)

        // Sweep exports leaked by a previous app run (view dismissed while a
        // download was in flight, so the share sheet — and its on-dismiss
        // cleanup — never appeared). `State(initialValue:)` re-runs this init
        // on every parent redraw, so the sweep must be once-per-process (the
        // lazy static below), or it would delete a file an active share sheet
        // is presenting. The first-ever init always precedes the first export,
        // so the single sweep can never race an in-flight export.
        _ = Self.sweepLeakedExportsOnce
        #if DEBUG
        UITestCacheOwnerHook.created(self)
        #endif
    }

    /// Root temp directory holding one UUID subdirectory per export
    /// (see `export(_:format:)`).
    nonisolated static var exportsRootDirectory: URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("session-exports", isDirectory: true)
    }

    /// Lazy static ⇒ runs exactly once per process, on first access.
    nonisolated private static let sweepLeakedExportsOnce: Void = {
        try? FileManager.default.removeItem(at: exportsRootDirectory)
    }()

    #if DEBUG
    @ObservationIgnored var sessionFilterDidVisit: (() -> Void)?
    #endif
    @ObservationIgnored private var cachedVisibleSessions: (
        query: String, projectID: String?, visibility: AutomatedSessionVisibility, rows: [SessionSummary]
    )?
    @ObservationIgnored private var cachedSessionGroups: SessionSidebarSections?

    private func invalidateSessionPresentation() {
        cachedVisibleSessions = nil
        cachedSessionGroups = nil
    }

    public func visibleSessions(
        searchText rawSearchText: String,
        selectedProjectID: String?,
        automatedVisibility: AutomatedSessionVisibility = .showAll
    ) -> [SessionSummary] {
        let query = Self.normalizedSearchQuery(rawSearchText)
        // Cache hits must still register the dependencies of a SwiftUI body.
        _ = sessions
        _ = pendingChanges
        _ = activeRemoteSearch
        _ = remoteSearchResults
        _ = sourceDisplayIsServerDriven
        _ = sourceDisplayOverrides
        if let cachedVisibleSessions,
           cachedVisibleSessions.query == query,
           cachedVisibleSessions.projectID == selectedProjectID,
           cachedVisibleSessions.visibility == automatedVisibility {
            return cachedVisibleSessions.rows
        }
        let rows = computeVisibleSessions(
            query: query, selectedProjectID: selectedProjectID, automatedVisibility: automatedVisibility
        ).filter { pendingChange(for: $0)?.removing != true }
        cachedVisibleSessions = (query, selectedProjectID, automatedVisibility, rows)
        cachedSessionGroups = nil
        return rows
    }

    private func computeVisibleSessions(
        query: String,
        selectedProjectID: String?,
        automatedVisibility: AutomatedSessionVisibility
    ) -> [SessionSummary] {
        let baseSessions = sessions.compactMap {
            #if DEBUG
            sessionFilterDidVisit?()
            #endif
            return displayedRow($0, automatedVisibility: automatedVisibility)
        }
        let projectFilteredSessions = baseSessions.filter { session in
            guard let selectedProjectID else { return true }
            return session.projectId == selectedProjectID
        }
        // The server's order is canonical (TAL-306).
        guard !query.isEmpty else {
            return projectFilteredSessions
        }

        let titleMatches: (SessionSummary) -> Bool = { $0.title?.lowercased().contains(query) == true }
        guard activeRemoteSearch == RemoteSearchScope(query: query, projectID: selectedProjectID),
              let remoteSearchResults
        else {
            return projectFilteredSessions.filter(titleMatches)
        }

        // The server's set and order (TAL-308), showing the loaded copy of a row so local edits stay current.
        let loadedByID = Dictionary(
            sessions.compactMap { session -> (String, SessionSummary)? in
                guard let sessionID = session.sessionId, !sessionID.isEmpty else { return nil }
                return (sessionID, session)
            },
            uniquingKeysWith: { first, _ in first }
        )
        return remoteSearchResults
            .map { result in result.sessionId.flatMap { loadedByID[$0] } ?? result }
            .compactMap { displayedRow($0, automatedVisibility: automatedVisibility) }
    }

    /// The row as the list shows it, or nil when hidden. A server that drives source display (TAL-3122) already
    /// filtered and grouped it, so only the device's delegated-subagent switch and the user's unanswered Settings
    /// choices apply; an older server's rows go through the App's own switches.
    private func displayedRow(_ session: SessionSummary, automatedVisibility: AutomatedSessionVisibility) -> SessionSummary? {
        guard sourceDisplayIsServerDriven == true else { return automatedVisibility.shows(session) ? session : nil }
        if session.isDelegatedSubagentSession, !automatedVisibility.showsSubagents { return nil }
        guard let sourceID = session.sourceDisplayId, let mode = sourceDisplayOverrides[sourceID]?.change.mode else {
            return session
        }
        var row = session
        switch mode {
        case .hidden: return nil
        case .grouped: row.sidebarGroup = Self.sidebarGroupKind(forSource: sourceID)
        case .inline: row.sidebarGroup = row.pinned == true ? "pinned" : "recent"
        case .other: break
        }
        return row
    }

    /// The group a grouped source's rows file under until the server lists them: `cron` files under Scheduled, every
    /// other source under its own id (TAL-3120).
    static func sidebarGroupKind(forSource sourceID: String) -> String {
        sourceID == "cron" ? "scheduled" : sourceID
    }

    /// Applies a Settings source display choice to the rows at once. Returns true once its write settled: the next list
    /// read is the server's answer, and the choice gives way to it, rolled back if the server refused it.
    @discardableResult
    public func applySourceDisplayChange(_ change: SidebarSourceDisplayChange) -> Bool {
        // An earlier write settling never replaces a later choice still being written, even one with the same mode.
        if change.settled, let pending = sourceDisplayOverrides[change.sourceID],
           pending.settledAtLoad == nil, pending.change.writeID != change.writeID {
            return false
        }
        sourceDisplayIsServerDriven = true
        sourceDisplayOverrides[change.sourceID] = SourceDisplayOverride(
            change: change, settledAtLoad: change.settled ? loadGeneration : nil
        )
        return change.settled
    }

    /// The excerpt explaining why `session` is listed for `searchText`, or nil
    /// when the row is not a content match for the search currently applied —
    /// the same guard `visibleSessions` uses, so a query typed ahead of the
    /// remote search never shows the previous query's excerpt.
    public func contentMatchPreview(for session: SessionSummary, searchText rawSearchText: String) -> String? {
        let query = Self.normalizedSearchQuery(rawSearchText)
        guard !query.isEmpty, activeRemoteSearch?.query == query, let sessionID = session.sessionId else {
            return nil
        }

        return remoteContentSearchPreviews[sessionID]
    }

    public func contentMatchMessageIndex(for session: SessionSummary, searchText: String, selectedProjectID: String?) -> Int? {
        let query = Self.normalizedSearchQuery(searchText)
        guard !query.isEmpty, activeRemoteSearch == RemoteSearchScope(query: query, projectID: selectedProjectID),
              let sessionID = session.sessionId
        else { return nil }
        // The displayed row can be the loaded list copy, with fresher metadata and no search fields.
        return remoteSearchResults?.first { $0.sessionId == sessionID && $0.matchType == "content" }?.matchMessageIdx
    }

    public func sidebarSections(
        searchText: String,
        selectedProjectID: String?,
        automatedVisibility: AutomatedSessionVisibility = .showAll
    ) -> SessionSidebarSections {
        let candidates = visibleSessions(
            searchText: searchText,
            selectedProjectID: selectedProjectID,
            automatedVisibility: automatedVisibility
        )
        _ = automatedSessionCounts
        _ = sidebarGroups
        if let cachedSessionGroups { return cachedSessionGroups }

        // The server files each row under its `sidebar_group` and counts each collapsible group (TAL-482, TAL-3120).
        let listed = collapsibleGroups(automatedVisibility: automatedVisibility)
        let kinds = Set(listed.map(\.kind))
        let sections = SessionSidebarSections(
            ordinary: candidates.filter { !kinds.contains($0.sidebarGroup ?? "") },
            groups: listed.map { group in
                let rows = candidates.filter { $0.sidebarGroup == group.kind }
                return CollapsibleSessionGroup(
                    kind: group.kind, title: group.title, sessions: rows,
                    totalCount: group.count ?? rows.count, countIsPartial: group.truncated ?? false
                )
            }
        )
        cachedSessionGroups = sections
        return sections
    }

    /// The collapsible groups in display order: the server's, with the user's unanswered Settings choices applied, or
    /// on an older server Scheduled and Webhook while the App's switches show them.
    private func collapsibleGroups(automatedVisibility: AutomatedSessionVisibility) -> [SessionSidebarGroup] {
        guard sourceDisplayIsServerDriven == true else {
            let counts = automatedSessionCounts
            return [
                automatedVisibility.showsCron ? SessionSidebarGroup(
                    kind: "scheduled", title: "", count: counts?.scheduled ?? 0, truncated: counts?.scheduledIsPartial
                ) : nil,
                automatedVisibility.showsWebhook ? SessionSidebarGroup(
                    kind: "webhook", title: "", count: counts?.webhook ?? 0, truncated: counts?.webhookIsPartial
                ) : nil,
            ].compactMap { $0.map(Self.localized) }
        }
        var groups = (sidebarGroups ?? []).filter { $0.collapsible == true }
        for override in sourceDisplayOverrides.values.sorted(by: { $0.change.sourceID < $1.change.sourceID }) {
            let kind = Self.sidebarGroupKind(forSource: override.change.sourceID)
            if override.change.mode == .grouped {
                if !groups.contains(where: { $0.kind == kind }) {
                    groups.append(SessionSidebarGroup(kind: kind, title: override.change.title, collapsible: true))
                }
            } else if override.change.mode != .other {
                groups.removeAll { $0.kind == kind }
            }
        }
        return groups.map(Self.localized)
    }

    /// The App's own captions for the groups it has always named; the server's English title for the rest.
    private static func localized(_ group: SessionSidebarGroup) -> SessionSidebarGroup {
        let title = switch group.kind {
        case "scheduled": AppSection.scheduled.title
        case "webhook": AppSection.webhook.title
        default: group.title
        }
        return SessionSidebarGroup(kind: group.kind, title: title, collapsible: true, count: group.count,
                                   truncated: group.truncated, sourceId: group.sourceId)
    }

    /// Shows the last rows, projects and active profile this device saw on the first frame of a
    /// cold launch (TAL-437), so the list never starts empty; the next loads replace each with the
    /// server's. This is the expected-success window, so it stays out of offline mode.
    public func paintCachedStateIfEmpty(modelContext: ModelContext) {
        if sessions.isEmpty,
           let cachedSessions = try? CacheStore.cachedSessions(serverURL: server, in: modelContext),
           !cachedSessions.isEmpty {
            sessions = cachedSessions
            isShowingCachedPaint = true
        }
        if projects.isEmpty, let cachedProjects = responseCache?.entry(ResponseCache.Kind.projects).load(ProjectsResponse.self) {
            projects = cachedProjects.projects ?? []
        }
        if activeProfileName == nil, let cachedProfiles = responseCache?.entry(ResponseCache.Kind.profiles).load(ProfilesResponse.self) {
            applyActiveProfile(cachedProfiles)
        }
        if agentStorage == nil {
            agentStorage = responseCache?.entry(ResponseCache.Kind.agentStorage).load(AgentStorage.self)
        }
        restoreCachedSidebarLayout()
    }

    /// A cache written before the counts or groups were cached has none, and the groups then show no total.
    private func restoreCachedSidebarLayout() {
        if automatedSessionCounts == nil {
            automatedSessionCounts = responseCache?.entry(ResponseCache.Kind.automatedSessionCounts)
                .load(AutomatedSessionCounts.self)
        }
        guard sidebarGroups == nil, sourceDisplayIsServerDriven == nil,
              let layout = responseCache?.entry(ResponseCache.Kind.sessionSidebarLayout).load(SessionSidebarLayout.self)
        else { return }
        sidebarGroups = layout.groups
        sourceDisplayIsServerDriven = layout.sourceDisplayIsServerDriven
    }


    /// Whether the rows are the cached paint, not yet replaced by a server answer. A failed load
    /// that is not a connectivity failure clears them, as the chat reverts its own cached paint, so
    /// saved rows never pass for live ones without the offline banner.
    private var isShowingCachedPaint = false

    /// Runs already prefetched, as `session|stream`, so each run costs one request at most.
    private var prefetchedRuns: Set<String> = []

    /// Warms the transcript cache for running chats this device has never opened (TAL-437), one
    /// bounded page each, so opening a run started elsewhere paints at once.
    public func prefetchRunningTranscripts(modelContext: ModelContext) async {
        #if DEBUG
        cacheWorkCount += 1
        defer { cacheWorkCount -= 1 }
        #endif
        let scope = resourceGeneration
        for session in sessions where session.isStreaming == true {
            guard scope == resourceGeneration else { return }
            guard let sessionID = Self.nonEmpty(session.sessionId) else { continue }
            let runKey = "\(sessionID)|\(session.activeStreamId ?? "")"
            guard !prefetchedRuns.contains(runKey) else { continue }
            let cacheVersion = resourceCacheVersion(for: sessionID)
            prefetchedRuns.insert(runKey)
            // A chat opened here already has its own cache, which the chat keeps current. Checked
            // again after the request, in case the chat saved a newer transcript meanwhile.
            guard !hasCachedTranscript(sessionID, in: modelContext),
                  let detail = try? await client.session(
                    id: sessionID,
                    messageLimit: ChatViewModel.messagePageLimit,
                    expandRenderable: true
                  ).session,
                  let messages = detail.messages,
                  scope == resourceGeneration,
                  cacheVersion == resourceCacheVersion(for: sessionID),
                  !messages.isEmpty,
                  !hasCachedTranscript(sessionID, in: modelContext)
            else { continue }
            try? writeCacheIfCurrent {
                try CacheStore.cacheMessages(
                    messages, serverURL: server, sessionID: sessionID, in: modelContext,
                    messagesOffset: detail.messagesOffset,
                    hasOlderMessages: (detail.messagesOffset ?? 0) > 0 || detail.messagesTruncated == true,
                    reactionProfile: detail.profile ?? session.profile ?? activeProfileName ?? "default"
                )
            }
        }
    }

    /// Runs `write` only if no server-scoped reset ran since this list was created
    /// (`ServerCacheGeneration`), so a list still open on a previous identity cannot cache its rows.
    private func writeCacheIfCurrent(_ write: () throws -> Void) rethrows {
        guard ServerCacheGeneration.current(for: server) == cacheGeneration else { return }
        try write()
    }

    private func hasCachedTranscript(_ sessionID: String, in modelContext: ModelContext) -> Bool {
        let cached = try? CacheStore.cachedMessages(serverURL: server, sessionID: sessionID, in: modelContext, limit: 1)
        return !(cached?.isEmpty ?? true)
    }

    @discardableResult
    public func load(
        modelContext: ModelContext? = nil,
        animation: Animation? = nil,
        waitForResult: Bool = false
    ) async -> Bool {
        // A coalesced caller that can return immediately leaves its request to the newer reload.
        await refreshQueue.run(waitForResult: waitForResult) {
            await self.performLoad(modelContext: modelContext, animation: animation)
        } ?? true
    }

    private func performLoad(
        modelContext: ModelContext?,
        animation: Animation?
    ) async -> Bool {
        loadGeneration += 1
        let generation = loadGeneration
        let claimCountAtStart = claimCount

        isLoading = true
        errorMessage = nil
        cacheErrorMessage = nil
        sessionLoadError = nil
        lastError = nil
        defer {
            if generation == loadGeneration {
                isLoading = false
            }
        }

        // Resolved before the request, so a list in flight across a profile switch cannot cache for the new profile.
        let agentStorageEntry = responseCache?.entry(ResponseCache.Kind.agentStorage)
        let countsEntry = responseCache?.entry(ResponseCache.Kind.automatedSessionCounts)
        let layoutEntry = responseCache?.entry(ResponseCache.Kind.sessionSidebarLayout)
        do {
            let needsYouGeneration = NeedsYouSnapshotStore.generation
            // A server that drives source display lists what its own settings choose (TAL-3122); an older one lists
            // every kind, which the App's switches then filter. The answer shows which server this is, and a list
            // asked the wrong way is asked again before it shows.
            var serverDriven = sourceDisplayIsServerDriven == true
            var response = try await sessionList(serverDriven: serverDriven)
            if let drives = response.drivesSourceDisplay, drives != serverDriven {
                guard generation == loadGeneration else { return true }
                serverDriven = drives
                response = try await sessionList(serverDriven: serverDriven)
            }
            guard generation == loadGeneration else { return true }
            if response.drivesSourceDisplay != nil { sourceDisplayIsServerDriven = serverDriven }
            let visibleSessions = (response.sessions ?? [])
                .filter { Self.nonEmpty($0.sessionId) != nil && $0.archived != true }
            applySessions(
                visibleSessions,
                archivedCount: response.archivedCount,
                animation: animation,
                claimCountAtStart: claimCountAtStart
            )
            automatedSessionCounts = response.automatedSessionCounts
            if let data = try? JSONEncoder().encode(response.automatedSessionCounts) {
                countsEntry?.save(data)
            }
            sidebarGroups = response.sidebarGroups
            let unanswered = sourceDisplayOverrides.filter { _, override in
                override.settledAtLoad.map { generation <= $0 } ?? true
            }
            if unanswered.count != sourceDisplayOverrides.count {
                sourceDisplayOverrides = unanswered
                answeredSourceDisplayChanges += 1
            }
            let layout = SessionSidebarLayout(groups: response.sidebarGroups, sourceDisplayIsServerDriven: sourceDisplayIsServerDriven ?? false)
            if let data = try? JSONEncoder().encode(layout) {
                layoutEntry?.save(data)
            }
            agentStorage = response.agentStorage
            if let data = try? JSONEncoder().encode(response.agentStorage) {
                agentStorageEntry?.save(data)
            }
            pendingChanges = pendingChanges.filter { key, change in
                guard key.hasPrefix("session:") else { return true }
                if let claim = change.snapshotClaim { return claim > claimCountAtStart }
                return !change.requiresRefresh
            }
            cachedDataReason = nil
            isShowingCachedPaint = false
            refreshNeedsYou(since: needsYouGeneration)

            if let modelContext {
                do {
                    // The applied rows, not the raw response: a stale list must not
                    // put stale metadata back into the cache the offline
                    // fallback reads.
                    try writeCacheIfCurrent { try CacheStore.cacheSessions(sessions, serverURL: server, in: modelContext) }
                } catch {
                    cacheErrorMessage = error.localizedDescription
                }
            }

            return true
        } catch {
            guard generation == loadGeneration else { return true }
            guard !APIError.isCancellation(error) else { return false }

            lastError = error
            sessionLoadError = error
            if isShowingCachedPaint {
                isShowingCachedPaint = false
                sessions = []
            }
            if let reason = CacheFallbackPolicy.reason(for: error), let modelContext {
                do {
                    let cachedSessions = try CacheStore.cachedSessions(serverURL: server, in: modelContext)
                    if !cachedSessions.isEmpty {
                        sessions = cachedSessions
                        restoreCachedSidebarLayout()
                        cachedDataReason = reason
                        errorMessage = nil
                    } else {
                        cachedDataReason = nil
                        errorMessage = error.localizedDescription
                    }
                } catch {
                    cacheErrorMessage = error.localizedDescription
                    cachedDataReason = nil
                    errorMessage = lastError?.localizedDescription
                }
            } else {
                cachedDataReason = nil
                errorMessage = error.localizedDescription
            }

            return false
        }
    }

    private func sessionList(serverDriven: Bool) async throws -> SessionsResponse {
        serverDriven ? try await client.sessions() : try await client.sessions(visibility: .showAll)
    }

    /// Off the list's refresh queue, so a slow server never holds the list back. `generation` is read before the
    /// list request, so a server switch while it was in flight voids the refresh.
    private func refreshNeedsYou(since generation: Int) {
        guard let needsYouStore else { return }
        Task { [client, server] in await needsYouStore.refresh(client: client, serverURL: server, since: generation) }
    }

    public func loadActiveProfile() async {
        await profileRefreshQueue.run { await self.performLoadActiveProfile() }
    }

    private func performLoadActiveProfile() async {
        // Checked per queued reload rather than once on entry: a switch can begin
        // while a follow-up is still waiting its turn. A poll that starts after
        // `switchActiveProfile` bumped the fence but before its request lands
        // would capture the new generation and pass the guard below, restoring
        // the profile the user just left.
        guard !isSwitchingActiveProfile else { return }

        isLoadingActiveProfile = true
        activeProfileErrorMessage = nil
        defer { isLoadingActiveProfile = false }

        let generation = activeProfileGeneration
        do {
            let response = try await client.profiles(caching: responseCache?.entry(ResponseCache.Kind.profiles))
            // A switch the user made while this request was in flight is newer
            // than the profile it reports, so reapplying it would show the wrong
            // active profile and rebuild profile-dependent views for it.
            guard generation == activeProfileGeneration else { return }
            applyActiveProfile(response)
        } catch {
            guard !APIError.isCancellation(error) else { return }

            activeProfileErrorMessage = error.localizedDescription
        }
    }

    public func switchActiveProfile(_ profile: ProfileSummary) async -> Bool {
        guard !isViewingCachedData else {
            activeProfileErrorMessage = String(localized: "Reconnect to the server to change profiles.")
            return false
        }

        guard let profileName = Self.nonEmpty(profile.name) else {
            activeProfileErrorMessage = String(localized: "The server did not provide a profile name.")
            return false
        }

        guard profileName != activeProfileName else { return true }
        return await switchActiveProfile(named: profileName, fallbackProfile: profile) != nil
    }

    /// Even the active profile is switched to explicitly so the server supplies a fresh canonical tip.
    public func switchToBotChat(profileName: String) async -> String? {
        actionErrorMessage = nil
        guard let response = await switchActiveProfile(named: profileName) else {
            actionErrorMessage = activeProfileErrorMessage
            return nil
        }
        let tip = response.botChatTip(for: profileName)
        if tip == nil { actionErrorMessage = ProfileSwitchResponse.botChatUnavailableMessage }
        return tip
    }

    private func switchActiveProfile(named profileName: String, fallbackProfile: ProfileSummary? = nil) async -> ProfileSwitchResponse? {
        guard !isSwitchingActiveProfile else { return nil }

        activeProfileGeneration += 1
        isSwitchingActiveProfile = true
        switchingActiveProfileName = profileName
        activeProfileErrorMessage = nil
        lastError = nil
        defer {
            isSwitchingActiveProfile = false
            switchingActiveProfileName = nil
        }

        do {
            let response = try await client.switchProfile(name: profileName)
            if let error = Self.nonEmpty(response.error) {
                activeProfileErrorMessage = error
                return nil
            }

            let resolvedName = Self.nonEmpty(response.active) ?? profileName
            // The switch response has no `single_profile_mode` field; carry the
            // last known value forward so the switcher visibility doesn't flap.
            let profileResponse = ProfilesResponse(
                profiles: response.profilesKeepingModelLabels(from: profileOptions),
                active: resolvedName,
                singleProfileMode: isSingleProfileMode
            )
            applyActiveProfile(
                profileResponse,
                fallbackProfile: fallbackProfile,
                fallbackDefaultModel: response.defaultModel
            )
            // Selected chats belong to the old profile; the server would refuse them now.
            isSelectingSessions = false
            selectedSessionsByID = [:]
            return response
        } catch {
            guard !APIError.isCancellation(error) else { return nil }

            lastError = error
            activeProfileErrorMessage = error.localizedDescription
            return nil
        }
    }

    /// Asks the server for the complete result within the selected project and
    /// visibility (TAL-308); `visibleSessions` shows it once it arrives.
    public func searchSessions(
        query rawQuery: String,
        selectedProjectID: String? = nil,
        automatedVisibility: AutomatedSessionVisibility = .showAll,
        content: Bool = true,
        depth: Int = 5,
        debounceNanoseconds: UInt64 = 350_000_000
    ) async {
        let query = Self.normalizedSearchQuery(rawQuery)
        let scope = RemoteSearchScope(query: query, projectID: selectedProjectID)
        activeRemoteSearch = scope
        remoteSearchResults = nil
        remoteContentSearchPreviews = [:]
        searchErrorMessage = nil

        guard !query.isEmpty, !isViewingCachedData else {
            isSearchingRemoteSessions = false
            return
        }

        do {
            if debounceNanoseconds > 0 {
                try await Task.sleep(nanoseconds: debounceNanoseconds)
            }

            guard !Task.isCancelled, activeRemoteSearch == scope else { return }

            isSearchingRemoteSessions = true
            let response = try await client.searchSessions(
                query: query,
                projectID: selectedProjectID,
                visibility: sourceDisplayIsServerDriven == true ? nil : automatedVisibility,
                sidebarRows: true,
                content: content,
                depth: depth
            )

            guard !Task.isCancelled, activeRemoteSearch == scope else { return }

            var seenSessionIDs = Set<String>()
            let results = (response.sessions ?? []).filter { result in
                guard let sessionID = result.sessionId, !sessionID.isEmpty else { return false }
                return seenSessionIDs.insert(sessionID).inserted
            }
            remoteSearchResults = results
            remoteContentSearchPreviews = Dictionary(
                results.compactMap { result -> (String, String)? in
                    guard result.matchType?.lowercased() == "content",
                          let sessionID = result.sessionId,
                          let preview = Self.normalizedMatchPreview(result.matchPreview)
                    else { return nil }
                    return (sessionID, preview)
                },
                uniquingKeysWith: { first, _ in first }
            )
            isSearchingRemoteSessions = false
        } catch {
            guard activeRemoteSearch == scope else { return }

            isSearchingRemoteSessions = false
            guard !APIError.isCancellation(error) else { return }

            remoteSearchResults = nil
            remoteContentSearchPreviews = [:]
            searchErrorMessage = error.localizedDescription
            lastError = error
        }
    }

    private var loadFailureRefreshResult: ActiveSessionStateRefreshResult {
        lastError == nil ? .unchanged : .failed
    }

    @discardableResult
    public func refreshActiveSessionStatesIfNeeded(
        streamIDs rawStreamIDs: [String],
        modelContext: ModelContext? = nil
    ) async -> ActiveSessionStateRefreshResult {
        #if DEBUG
        cacheWorkCount += 1
        defer { cacheWorkCount -= 1 }
        #endif
        guard !isViewingCachedData, !isLoading else { return .unchanged }

        let streamIDs = Self.normalizedStreamIDs(rawStreamIDs)
        guard !streamIDs.isEmpty else {
            return await load(modelContext: modelContext) ? .reloaded : loadFailureRefreshResult
        }

        for streamID in streamIDs {
            do {
                let response = try await client.chatStreamStatus(streamID: streamID)
                guard response.active == false else { continue }
                return await load(modelContext: modelContext) ? .reloaded : loadFailureRefreshResult
            } catch {
                guard !APIError.isCancellation(error) else { return .unchanged }
                if case APIError.unauthorized = error {
                    lastError = error
                    return .failed
                }
                continue
            }
        }

        return .unchanged
    }

    public func loadSessionForDeepLink(id rawSessionID: String, modelContext: ModelContext? = nil) async -> SessionSummary? {
        #if DEBUG
        cacheWorkCount += 1
        defer { cacheWorkCount -= 1 }
        #endif
        let sessionID = rawSessionID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sessionID.isEmpty else { return nil }

        if let loadedSession = sessions.first(where: { $0.sessionId == sessionID }) {
            return loadedSession
        }

        let version = resourceReadVersion(for: sessionID)
        actionErrorMessage = nil
        lastError = nil

        if let modelContext {
            do {
                if let cachedSession = try CacheStore.cachedSessions(serverURL: server, in: modelContext)
                    .first(where: { $0.sessionId == sessionID }) {
                    return cachedSession
                }
            } catch {
                cacheErrorMessage = error.localizedDescription
            }
        }

        do {
            let response = try await client.session(id: sessionID, includeMessages: false, messageLimit: nil)
            guard version == resourceReadVersion(for: sessionID) else { return nil }
            guard let sessionDetail = response.session else {
                actionErrorMessage = String(localized: "The server did not return the linked session.")
                return nil
            }

            let session = SessionSummary(from: sessionDetail)
            if session.archived != true,
               !sessions.contains(where: { $0.sessionId == session.sessionId }) {
                claimRow(session, inserting: true)
            }

            if let modelContext {
                do {
                    try writeCacheIfCurrent { try CacheStore.cacheSession(session, serverURL: server, in: modelContext) }
                } catch {
                    cacheErrorMessage = error.localizedDescription
                }
            }

            return session
        } catch {
            guard version == resourceReadVersion(for: sessionID) else { return nil }
            lastError = error
            actionErrorMessage = error.localizedDescription
            return nil
        }
    }

    /// Verifies the session an opened row shows.
    ///
    /// Rows the server flags `access_provisional` (TAL-2508: CLI, Claude Code and messaging) open at once and reload
    /// their detail alongside: `GET /api/session` is the server's authority on the
    /// session's canonical identity and whether it is writable, and the server claims a
    /// CLI session on its first send. The read is the opened chat's first transcript
    /// request (`takeOpenVerification`), and the chat shows a failure with its retry.
    /// Other rows and cached (offline) browsing skip the request.
    ///
    /// Returns nil when the load failed or a later tap superseded this one.
    public func sessionToOpen(
        for session: SessionSummary,
        modelContext: ModelContext? = nil
    ) async -> SessionSummary? {
        #if DEBUG
        cacheWorkCount += 1
        defer { cacheWorkCount -= 1 }
        #endif
        openGeneration += 1
        let generation = openGeneration

        guard !isViewingCachedData,
              session.accessProvisional == true,
              let sessionId = Self.nonEmpty(session.sessionId)
        else {
            openVerification = nil
            return session
        }

        let version = resourceReadVersion(for: sessionId)
        // A second tap on the row joins the read still verifying it.
        let task = openVerification.flatMap { $0.sessionID == sessionId && !$0.isAnswered ? $0.task : nil }
            ?? Task { [client] in try await ChatViewModel.requestSessionLoad(sessionId, client: client) }
        openVerification = (sessionId, task, false)
        defer { if openVerification?.task == task { openVerification?.isAnswered = true } }

        do {
            guard let detail = try await task.value.session else {
                throw APIError.http(statusCode: -1, body: nil)
            }
            guard generation == openGeneration, version == resourceReadVersion(for: sessionId) else { return nil }

            // A list refresh can land while the load is in flight, so the merge base is
            // the current row rather than the pre-await snapshot — otherwise
            // `refreshRow` would roll the freshly loaded row back to stale list-only
            // metadata.
            let currentRow = sessions.first(where: { $0.sessionId == sessionId }) ?? session
            let loadedSession = SessionSummary(from: detail).merging(onto: currentRow)
            refreshRow(with: loadedSession, modelContext: modelContext)
            return loadedSession
        } catch {
            return nil
        }
    }

    /// The opened chat's first transcript request, when its row's open already sent it.
    func takeOpenVerification(for sessionID: String) -> Task<SessionResponse, Error>? {
        guard let verification = openVerification, verification.sessionID == sessionID else { return nil }
        openVerification = nil
        return verification.task
    }

    /// Keeps the list row in step with what the detail authoritatively reported.
    /// `SessionRowActionPolicy` reads the row's own read-only state, so on a
    /// regular-width layout the still-visible sidebar would otherwise keep offering
    /// stale actions until the next load. Only an existing row is
    /// replaced — opening a session never adds one to the list.
    private func refreshRow(with session: SessionSummary, modelContext: ModelContext?) {
        guard claimRow(session, inserting: false), let modelContext else { return }
        do {
            try writeCacheIfCurrent { try CacheStore.cacheSession(session, serverURL: server, in: modelContext) }
        } catch {
            cacheErrorMessage = error.localizedDescription
        }
    }

    /// Puts `session` in the list and claims it against any list load already in
    /// flight, so that load's response keeps it (see `reconcilingClaimedRows`).
    /// An existing row is replaced; a missing one is added at the top only when
    /// `inserting`. Returns false when no row was claimed.
    @discardableResult
    private func claimRow(_ session: SessionSummary, inserting: Bool) -> Bool {
        guard let sessionId = Self.nonEmpty(session.sessionId) else { return false }

        if let index = sessions.firstIndex(where: { $0.sessionId == sessionId }) {
            sessions[index] = session
        } else if inserting {
            sessions.insert(session, at: Self.insertionIndex(for: session, in: sessions))
        } else {
            return false
        }

        // A detail refresh of a row the list inserted keeps it restorable: a
        // response older than the insert still predates the row.
        let inserted = inserting || claimedRows[sessionId]?.inserted == true
        claimCount += 1
        claimedRows[sessionId] = (session, claimCount, inserted)
        return true
    }

    public func setPinned(
        _ pinned: Bool,
        for session: SessionSummary,
        modelContext: ModelContext? = nil,
        animation: Animation? = nil
    ) async -> Bool {
        await changeSession(session, label: pinned ? String(localized: "Pin") : String(localized: "Unpin"), pinned: pinned, modelContext: modelContext, animation: animation) { id in
            try await self.sessionMutator.setPinned(pinned, sessionID: id)
        }
    }

    public func archive(
        _ session: SessionSummary,
        modelContext: ModelContext? = nil,
        animation: Animation? = nil
    ) async -> Bool {
        await changeSession(session, label: String(localized: "Archive"), removing: true, offerUndo: true, modelContext: modelContext, animation: animation) { id in
            try await self.sessionMutator.archive(sessionID: id)
        }
    }

    /// Unarchives the chat behind `archiveUndo`, then reloads the list so the
    /// server's order and fields win. A failure keeps the undo offered for retry.
    public func undoArchive(modelContext: ModelContext? = nil, animation: Animation? = nil) async -> Bool {
        guard let undo = archiveUndo else { return false }
        archiveUndoTask?.cancel()
        let didUndo = await changeSession(SessionSummary(sessionId: undo.sessionID), label: String(localized: "Restore"), modelContext: modelContext, animation: animation, confirmed: {
            self.removedRows.removeValue(forKey: undo.sessionID)
            if self.archiveUndo?.offer == undo.offer { self.archiveUndo = nil }
        }) { id in
            try await self.sessionMutator.unarchive(sessionID: id)
        }
        if archiveUndo?.offer == undo.offer { archiveUndo?.undoFailed = true }
        return didUndo
    }

    public func dismissArchiveUndo() {
        archiveUndoTask?.cancel()
        archiveUndo = nil
    }

    private func offerArchiveUndo(for sessionID: String) {
        archiveUndoTask?.cancel()
        archiveUndoOffers += 1
        let undo = SessionArchiveUndo(sessionID: sessionID, offer: archiveUndoOffers)
        archiveUndo = undo
        archiveUndoTask = Task { [weak self, archiveUndoLifetime, archiveUndoClock] in
            try? await archiveUndoClock.sleep(for: archiveUndoLifetime)
            guard !Task.isCancelled, let self, self.archiveUndo == undo else { return }
            self.archiveUndo = nil
        }
    }

    public func delete(
        _ session: SessionSummary,
        modelContext: ModelContext? = nil,
        animation: Animation? = nil
    ) async -> Bool {
        await changeSession(session, label: String(localized: "Delete"), removing: true, clearTranscript: true, modelContext: modelContext, animation: animation) { id in
            try await self.sessionMutator.delete(sessionID: id)
        }
    }

    /// Stops a run card's live stream with the chat's Stop request (TAL-1460): the row shows the run stopped at once.
    /// A refusal rolls back with the server's error; an unknown outcome reloads the list, and rolls back only if the
    /// server still lists the run as live.
    public func stopRun(_ session: SessionSummary, modelContext: ModelContext? = nil) async {
        #if DEBUG
        cacheWorkCount += 1
        defer { cacheWorkCount -= 1 }
        #endif
        guard !isViewingCachedData, session.isStreaming == true, let streamID = Self.nonEmpty(session.activeStreamId),
              stoppedStreamIDs.insert(streamID).inserted else { return }
        actionErrorMessage = nil
        sessions = showingStoppedRuns(sessions)
        do {
            let response = try await client.cancelChat(streamID: streamID)
            guard response.ok != false else {
                rollBackStop(of: streamID)
                actionErrorMessage = response.error ?? String(localized: "The server did not stop the run.")
                return
            }
        } catch {
            guard !APIError.isCancellation(error) else {
                rollBackStop(of: streamID)
                return
            }
            _ = await load(modelContext: modelContext)
            // The reload drops the stream from the set once the server no longer lists it as live.
            if stoppedStreamIDs.contains(streamID) {
                rollBackStop(of: streamID)
                actionErrorMessage = error.localizedDescription
            }
            return
        }
        _ = await load(modelContext: modelContext)
    }

    /// `rows` with every run the user stopped shown stopped.
    private func showingStoppedRuns(_ rows: [SessionSummary]) -> [SessionSummary] {
        guard !stoppedStreamIDs.isEmpty else { return rows }
        return rows.map { row in
            guard let streamID = row.activeStreamId, stoppedStreamIDs.contains(streamID) else { return row }
            var stopped = row
            stopped.isStreaming = false
            return stopped
        }
    }

    private func rollBackStop(of streamID: String) {
        stoppedStreamIDs.remove(streamID)
        sessions = sessions.map { row in
            guard row.activeStreamId == streamID else { return row }
            var running = row
            running.isStreaming = true
            return running
        }
    }

    static let bulkActionLimit = 200

    public var selectedSessionCount: Int { selectedSessionsByID.count }

    public func isSelected(_ session: SessionSummary) -> Bool {
        guard let sessionId = Self.nonEmpty(session.sessionId) else { return false }
        return selectedSessionsByID[sessionId] != nil
    }

    /// Whether any selected row allows the action. The server still answers for each ID.
    public func canPerformBulkAction(_ action: SessionBulkAction) -> Bool {
        guard !isPerformingBulkAction, !isViewingCachedData else { return false }
        return selectedSessionsByID.values.contains {
            !isMutating($0) && (action == .delete ? SessionRowActionPolicy.canDelete($0) : SessionRowActionPolicy.canArchive($0))
        }
    }

    public func beginSelectingSessions() {
        guard !isPerformingBulkAction else { return }
        isSelectingSessions = true
    }

    public func endSelectingSessions() {
        guard !isPerformingBulkAction else { return }
        isSelectingSessions = false
        selectedSessionsByID = [:]
    }

    public func toggleSelection(_ session: SessionSummary) {
        guard isSelectingSessions,
              !isPerformingBulkAction,
              SessionRowActionPolicy.isBulkSelectable(session),
              let sessionId = Self.nonEmpty(session.sessionId)
        else { return }
        if selectedSessionsByID.removeValue(forKey: sessionId) == nil {
            selectedSessionsByID[sessionId] = session
        }
    }

    public func allSelected(_ sessions: [SessionSummary]) -> Bool {
        let selectable = sessions.filter(SessionRowActionPolicy.isBulkSelectable)
        return !selectable.isEmpty && selectable.allSatisfy(isSelected)
    }

    /// Selects every selectable row in `sessions`, or clears the selection when they are all selected.
    public func toggleSelectAll(_ sessions: [SessionSummary]) {
        guard isSelectingSessions, !isPerformingBulkAction else { return }
        let selectable = sessions.filter(SessionRowActionPolicy.isBulkSelectable)
        if allSelected(selectable) {
            selectedSessionsByID = [:]
        } else {
            for session in selectable {
                if let sessionId = Self.nonEmpty(session.sessionId) { selectedSessionsByID[sessionId] = session }
            }
        }
    }

    /// Runs one bulk call for every selected ID and returns the sessions the server
    /// changed. Failed IDs stay selected and the alert names how many failed and why;
    /// the mode ends once nothing is left selected.
    public func performBulkAction(
        _ action: SessionBulkAction,
        modelContext: ModelContext? = nil,
        animation: Animation? = nil
    ) async -> [SessionSummary] {
        #if DEBUG
        cacheWorkCount += 1
        defer { cacheWorkCount -= 1 }
        #endif
        let sessionIDs = selectedSessionsByID.keys.filter { !mutatingSessionIDs.contains($0) && pendingChanges["session:\($0)"] == nil }.sorted()
        guard !sessionIDs.isEmpty, !isPerformingBulkAction, !isViewingCachedData, !isSwitchingActiveProfile else { return [] }

        let scope = resourceGeneration
        let label = action == .delete ? String(localized: "Delete") : action == .archive ? String(localized: "Archive") : String(localized: "Restore")
        let changes = Dictionary(uniqueKeysWithValues: sessionIDs.map { ($0, PendingResourceChange(label: label, title: nil, color: nil)) })
        for (id, change) in changes { pendingChanges["session:\(id)"] = change }
        isPerformingBulkAction = true
        mutatingSessionIDs.formUnion(sessionIDs)
        defer {
            if scope == resourceGeneration {
                isPerformingBulkAction = false
                mutatingSessionIDs.subtract(sessionIDs)
                for (id, change) in changes where pendingChanges["session:\(id)"]?.id == change.id && pendingChanges["session:\(id)"]?.requiresRefresh != true && pendingChanges["session:\(id)"]?.snapshotClaim == nil {
                    pendingChanges.removeValue(forKey: "session:\(id)")
                }
            }
        }
        actionErrorMessage = nil
        lastError = nil

        // The route takes at most `bulkActionLimit` IDs a call (the contract's cap).
        var results: [SessionBulkResult] = []
        var changed: [SessionSummary] = []
        do {
            for start in stride(from: 0, to: sessionIDs.count, by: Self.bulkActionLimit) {
                let chunk = Array(sessionIDs[start..<min(start + Self.bulkActionLimit, sessionIDs.count)])
                let response = try await sessionMutator.bulk(action, sessionIDs: chunk)
                guard scope == resourceGeneration else { return [] }
                let chunkResults = (response.results ?? []).filter { chunk.contains($0.sessionId ?? "") }
                results += chunkResults
                var removedIDs: [String] = []
                for result in chunkResults {
                    guard let id = result.sessionId else { continue }
                    if result.ok == true, let session = selectedSessionsByID.removeValue(forKey: id) {
                        metadataVersions[id, default: 0] += 1
                        if action != .unarchive { removedIDs.append(id) }
                        changed.append(session)
                    }
                    // Stop marking an answered item pending while later chunks run.
                    pendingChanges.removeValue(forKey: "session:\(id)")
                }
                removeConfirmedRows(removedIDs, clearTranscript: action == .delete, modelContext: modelContext)
            }
        } catch {
            guard scope == resourceGeneration else { return [] }
            if !APIError.isCancellation(error) {
                lastError = error
                actionErrorMessage = error.localizedDescription
            }
        }
        guard scope == resourceGeneration else { return [] }
        let failedIDs = sessionIDs.filter { selectedSessionsByID[$0] != nil }
        if !failedIDs.isEmpty {
            let failure = results.first { $0.ok != true }?.error
                ?? actionErrorMessage
                ?? String(localized: "The server did not report a result.")
            actionErrorMessage = String(
                localized: "Failed for \(failedIDs.count) of \(sessionIDs.count) chats: \(failure)"
            )
        } else {
            actionErrorMessage = nil
            if selectedSessionsByID.isEmpty { isSelectingSessions = false }
        }

        claimCount += 1
        for id in sessionIDs where pendingChanges["session:\(id)"] != nil {
            pendingChanges["session:\(id)"]?.snapshotClaim = claimCount
        }
        let reconciled = await load(modelContext: modelContext, animation: animation)
        guard scope == resourceGeneration else { return [] }
        if !reconciled {
            for id in sessionIDs where selectedSessionsByID[id] != nil {
                if var pending = pendingChanges["session:\(id)"] { pending.requiresRefresh = true; pendingChanges["session:\(id)"] = pending }
            }
        }
        return changed
    }

    public func isMutating(_ session: SessionSummary) -> Bool {
        guard let sessionId = Self.nonEmpty(session.sessionId) else { return false }
        return mutatingSessionIDs.contains(sessionId) || pendingChanges["session:\(sessionId)"] != nil
    }

    public func rename(_ session: SessionSummary, to rawTitle: String, modelContext: ModelContext? = nil) async -> Bool {
        guard !isViewingCachedData else {
            actionErrorMessage = String(localized: "Reconnect to the server to rename a session.")
            return false
        }
        guard let title = Self.nonEmpty(rawTitle) else {
            actionErrorMessage = String(localized: "Enter a session title.")
            return false
        }
        guard pendingChange(for: session) == nil else { return false }

        var renamed: SessionSummary?
        return await changeSession(session, label: String(localized: "Rename"), title: title, modelContext: modelContext, reload: false, confirmed: {
            if let renamed {
                self.refreshRow(with: renamed, modelContext: modelContext)
            }
        }) { id in
            let response = try await self.sessionMutator.rename(sessionID: id, title: title)
            guard let confirmed = response.session, confirmed.sessionId == id, let resolvedTitle = Self.nonEmpty(confirmed.title) else {
                throw ResourceMutationError(message: String(localized: "The server did not return the renamed session title."))
            }
            let base = self.sessions.first { $0.sessionId == id } ?? session
            // Older servers echo the raw title. Keep the previous search title until a fresh list arrives.
            let searchTitle = response.searchTitle ?? base.searchTitle ?? SessionRowPresentation.displayTitle(for: base)
            renamed = base.replacingTitle(with: resolvedTitle, searchTitle: searchTitle, updatedAt: confirmed.updatedAt)
        }
    }

    public func duplicate(_ session: SessionSummary, modelContext: ModelContext? = nil) async -> SessionSummary? {
        #if DEBUG
        cacheWorkCount += 1
        defer { cacheWorkCount -= 1 }
        #endif
        guard SessionRowActionPolicy.canDuplicate(session) else {
            actionErrorMessage = String(localized: "This command is not available in the mobile app.")
            return nil
        }

        guard let sessionId = Self.nonEmpty(session.sessionId) else {
            actionErrorMessage = String(localized: "The server did not provide a session ID.")
            return nil
        }

        guard beginSessionMutation(sessionId) else { return nil }
        let scope = resourceGeneration
        defer { if scope == resourceGeneration { endSessionMutation(sessionId) } }

        actionErrorMessage = nil
        lastError = nil

        do {
            let result = try await sessionMutator.duplicate(sessionID: sessionId)
            guard scope == resourceGeneration else { return nil }

            guard let duplicatedSession = result.session else {
                actionErrorMessage = result.errorMessage
                return nil
            }

            await load(modelContext: modelContext)
            guard scope == resourceGeneration else { return nil }
            if !sessions.contains(where: { $0.sessionId == duplicatedSession.sessionId }) {
                // The reload may have been coalesced into a load already in flight,
                // whose response predates the copy.
                claimRow(duplicatedSession, inserting: true)

                if let modelContext {
                    do {
                        try writeCacheIfCurrent { try CacheStore.cacheSessions(sessions, serverURL: server, in: modelContext) }
                    } catch {
                        cacheErrorMessage = error.localizedDescription
                    }
                }
            }
            return duplicatedSession
        } catch {
            guard scope == resourceGeneration else { return nil }
            lastError = error
            actionErrorMessage = error.localizedDescription
            return nil
        }
    }

    /// Downloads the session transcript (`GET /api/session/export`) and writes
    /// it to a unique temp directory so the share sheet can offer it as a file
    /// with a real filename. Returns the file URL, or nil after surfacing the
    /// failure through the standard action-error alert. The caller owns
    /// cleanup of the returned file's parent directory after sharing.
    public func export(_ session: SessionSummary, format: SessionExportFormat) async -> URL? {
        guard !isViewingCachedData else {
            actionErrorMessage = String(localized: "Reconnect to the server to export a session.")
            return nil
        }

        guard let sessionId = Self.nonEmpty(session.sessionId) else {
            actionErrorMessage = String(localized: "The server did not provide a session ID.")
            return nil
        }

        // Reuses the per-session mutation gate: it disables the row's other
        // actions while the download runs (the "progress state") and blocks a
        // double-tap from firing two exports.
        guard beginSessionMutation(sessionId) else { return nil }
        let scope = resourceGeneration
        defer { if scope == resourceGeneration { endSessionMutation(sessionId) } }

        actionErrorMessage = nil
        lastError = nil

        do {
            let file = try await client.exportSession(
                id: sessionId,
                format: format,
                fallbackTitle: session.title
            )

            guard scope == resourceGeneration else { return nil }
            let directory = Self.exportsRootDirectory
                .appendingPathComponent(UUID().uuidString, isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

            let fileURL = directory.appendingPathComponent(file.filename)
            try file.data.write(to: fileURL, options: .atomic)
            return fileURL
        } catch {
            guard !APIError.isCancellation(error) else { return nil }

            lastError = error
            actionErrorMessage = error.localizedDescription
            return nil
        }
    }

    /// - Parameter silently: `true` when this reload is a side effect of loading
    ///   the session list rather than something the user asked for.
    ///   `actionErrorMessage` is presented as a modal, so only a project action
    ///   the user actually requested may fail into it — otherwise a transient
    ///   `/api/projects` failure interrupts them once per list refresh.
    @discardableResult
    public func loadProjects(silently: Bool = false) async -> Bool {
        isLoadingProjects = true
        // A silent reload neither writes to the action-alert channel nor clears
        // it: an alert the user has not acknowledged yet — a rename that just
        // failed — must not be dismissed out from under them by a refresh they
        // did not ask for.
        if !silently {
            actionErrorMessage = nil
        }
        lastError = nil
        defer { isLoadingProjects = false }

        // Advance for this request as well as for mutations, so of two reloads
        // in flight only the later one applies. `load` fences itself the same
        // way; without it a delayed earlier response could overwrite a newer
        // snapshot when a project changes remotely between the two.
        projectsGeneration += 1
        let generation = projectsGeneration
        let scope = resourceGeneration
        do {
            let response = try await client.projects(caching: responseCache?.entry(ResponseCache.Kind.projects))
            // A project the user created, renamed or deleted while this request
            // was in flight is newer than the snapshot it returns, so adopting
            // it would make that mutation disappear until the next refresh.
            // A profile change also fences it: the refresh loads the profile
            // alongside projects (TAL-845), so reload for the profile now active.
            guard generation == projectsGeneration else {
                return scope == resourceGeneration ? false : await loadProjects(silently: silently)
            }
            projects = response.projects ?? []
            pendingChanges = pendingChanges.filter { !$0.key.hasPrefix("project:") || !$0.value.requiresRefresh }
            return true
        } catch {
            guard generation == projectsGeneration else { return false }
            guard !APIError.isCancellation(error) else { return false }

            lastError = error
            if !silently {
                actionErrorMessage = error.localizedDescription
            }
            return false
        }
    }

    public func move(_ session: SessionSummary, to projectID: String?, modelContext: ModelContext? = nil) async {
        let projectName = projects.first { $0.projectId == projectID }?.name ?? String(localized: "No Project")

        _ = await changeSession(session, label: String(localized: "Move to \(projectName)"), moving: true, modelContext: modelContext) { id in
            try await self.sessionMutator.move(sessionID: id, to: projectID)
        }
    }

    public func createProject(
        named rawName: String,
        color: String,
        moving session: SessionSummary,
        modelContext: ModelContext? = nil
    ) async -> Bool {
        guard let id = Self.nonEmpty(session.sessionId), beginSessionMutation(id) else { return false }
        let scope = resourceGeneration
        var holdsCreationClaim = true

        defer {
            if scope == resourceGeneration { if holdsCreationClaim { endSessionMutation(id) } }
        }
        guard let project = await createProject(named: rawName, color: color), scope == resourceGeneration else { return false }
        // Release the creation claim before entering the shared move owner.
        holdsCreationClaim = false
        endSessionMutation(id)
        await move(session, to: project.projectId, modelContext: modelContext)
        return actionErrorMessage == nil && scope == resourceGeneration
    }

    public func createEmptyProject(
        named rawName: String,
        color: String,
        modelContext: ModelContext? = nil
    ) async -> Bool {
        let scope = resourceGeneration
        guard await createProject(named: rawName, color: color) != nil, scope == resourceGeneration else { return false }
        _ = await load(modelContext: modelContext)
        return true
    }

    /// Both creation entry points share one provisional row and adopt only the returned server identity.
    private func createProject(named rawName: String, color: String) async -> ProjectSummary? {
        guard let name = Self.nonEmpty(rawName) else {
            actionErrorMessage = String(localized: "Enter a project name.")
            return nil
        }
        guard pendingChanges["project:new"] == nil else {
            if pendingChanges["project:new"]?.requiresRefresh == true {
                actionErrorMessage = String(localized: "The previous creation has an unknown outcome. Refresh projects before trying again.")
            }
            return nil
        }

        var created: ProjectSummary?
        let success = await changeResource(key: "project:new", label: String(localized: "Create"), title: name, color: color, reconcileFailure: true) {
            let response = try await self.client.createProject(name: name, color: color)
            try validateResourceMutation(ok: response.ok, error: response.error)
            guard let project = response.project else {
                throw ResourceMutationError(message: String(localized: "The server did not return the new project."))
            }
            guard Self.nonEmpty(project.projectId) != nil else {
                throw ResourceMutationError(message: String(localized: "The server did not return the new project ID."))
            }
            return project
        } confirmed: { project in
            created = project
            self.upsertProject(project)
        } reconcile: { committed in
            if committed { return true }
            return await self.loadProjects(silently: true)
        }
        return success ? created : nil
    }

    public func delete(_ project: ProjectSummary, modelContext: ModelContext? = nil) async -> Bool {
        guard let id = Self.nonEmpty(project.projectId) else { return false }
        guard pendingChanges["project:\(id)"] == nil else { return false }

        return await changeResource(key: "project:\(id)", label: String(localized: "Delete")) {
            let response = try await self.client.deleteProject(id: id)
            try validateResourceMutation(ok: response.ok, error: response.error)
        } confirmed: { _ in
            self.projectsGeneration += 1
            self.projects.removeAll { $0.projectId == id }
        } reconcile: { committed in
            if !committed { await self.loadProjects(silently: true) }
            return await self.load(modelContext: modelContext)
        }
    }

    public func rename(_ project: ProjectSummary, named rawName: String, color: String?) async -> Bool {
        guard let id = Self.nonEmpty(project.projectId), let name = Self.nonEmpty(rawName) else {
            actionErrorMessage = String(localized: "Enter a project name.")
            return false
        }
        guard pendingChanges["project:\(id)"] == nil else { return false }

        return await changeResource(key: "project:\(id)", label: String(localized: "Rename"), title: name, color: color) {
            let response = try await self.client.renameProject(id: id, name: name, color: color)
            try validateResourceMutation(ok: response.ok, error: response.error)
            guard let project = response.project, project.projectId == id else {
                throw ResourceMutationError(message: String(localized: "The server did not return the renamed project ID."))
            }
            return project
        } confirmed: { self.upsertProject($0) } reconcile: { committed in
            if committed { return true }
            return await self.loadProjects(silently: true)
        }
    }

    /// Creates a new session. `profile` pins it to a specific server profile (the "New Chat
    /// in <Profile>" App Intent, #339); nil keeps the legacy behavior of letting the server
    /// use its active profile (the "+" button / plain New Chat). `projectID` files it under the
    /// project the list is filtered to (TAL-455); the row shows the server's returned `project_id`.
    public func createSession(
        modelContext: ModelContext? = nil,
        profile: String? = nil,
        provider: String? = nil,
        projectID: String? = nil
    ) async -> SessionSummary? {
        switch await createSessionResult(modelContext: modelContext, profile: profile, provider: provider, projectID: projectID) {
        case .started(let session, _): return session
        case .failed: return nil
        }
    }

    /// A diagnostic `executionMode` starts the chat through the profile's Agent owner (TAL-1045). Its `requestID`
    /// makes the creation safe to retry after an unconfirmed response: the server returns the chat it already made.
    public func createSessionResult(
        modelContext: ModelContext? = nil,
        profile: String? = nil,
        provider: String? = nil,
        projectID: String? = nil,
        executionMode: ExecutionMode? = nil,
        requestID: String? = nil,
        settings: ChatDraftSettings? = nil,
        enabledToolsets: [String]? = nil
    ) async -> ChatSessionStartResult {
        #if DEBUG
        cacheWorkCount += 1
        defer { cacheWorkCount -= 1 }
        #endif
        var didRequestCreation = false
        isCreatingSession = true
        actionErrorMessage = nil
        lastError = nil
        defer { isCreatingSession = false }

        do {
            let workspaces = try await client.workspaces()
            let workspace = settings?.workspacePath ?? workspaces.last ?? workspaces.workspaces?.compactMap(\.path).first
            try Task.checkCancellation()
            didRequestCreation = true
            // TAL-2505: a provider alone goes to the server, which starts the chat on that provider's first model.
            let response = try await client.createSession(
                workspace: workspace,
                model: settings?.modelID,
                modelProvider: settings?.modelProviderID ?? (settings?.modelID == nil ? Self.nonEmpty(provider) : nil),
                profile: Self.nonEmpty(settings?.profileName) ?? Self.nonEmpty(profile),
                projectID: Self.nonEmpty(projectID),
                enabledToolsets: enabledToolsets,
                executionMode: executionMode,
                requestID: requestID
            )
            try Task.checkCancellation()

            guard let sessionDetail = response.session else {
                let message = String(localized: "The server did not return the new session.")
                actionErrorMessage = message
                return .failed(message, canRetry: false)
            }

            let newSession = SessionSummary(from: sessionDetail)
            guard newSession.sessionId?.isEmpty == false else {
                let message = String(localized: "The server did not return the new session ID.")
                actionErrorMessage = message
                return .failed(message, canRetry: false)
            }

            claimRow(newSession, inserting: true)

            if let modelContext {
                do {
                    try writeCacheIfCurrent { try CacheStore.cacheSession(newSession, serverURL: server, in: modelContext) }
                } catch {
                    cacheErrorMessage = error.localizedDescription
                }
            }

            return .started(newSession, detail: sessionDetail)
        } catch {
            let retriesSameCreation = executionMode?.isDiagnostic == true && requestID != nil
            let result = ChatSessionStartResult.failed(
                Self.creationFailureMessage(error, executionMode: executionMode),
                canRetry: !didRequestCreation || retriesSameCreation || APIError.isDefinitiveWriteFailure(error),
                error: error
            )
            guard !APIError.isCancellation(error) else { return result }
            lastError = error
            actionErrorMessage = error.localizedDescription
            return result
        }
    }

    /// The server's `execution_mode_unavailable` refusal names why in a code the App words (TAL-1045).
    private static func creationFailureMessage(_ error: Error, executionMode: ExecutionMode?) -> String {
        guard let executionMode, let apiError = error as? APIError, apiError.serverCode == "execution_mode_unavailable",
              let reason = ExecutionModeOption(mode: executionMode, available: false, reason: apiError.serverReason).reasonTitle
        else { return error.localizedDescription }
        return String(localized: "\(executionMode.title) isn't available: \(reason)")
    }

    /// TAL-1045: the modes the server reported for `executionModesProfile`.
    private var executionModeOptions: [ExecutionModeOption] = []
    private var executionModesProfile: String?
    private var executionModesSelectable: Bool?
    public private(set) var selectedNewChatExecutionMode: ExecutionMode = .normal

    /// The server offers a choice unless it explicitly hides it. Modes read for another profile are
    /// never offered, so a profile switch cannot carry a choice into a request it does not hold for.
    public var newChatExecutionModes: [ExecutionModeOption] {
        executionModesProfile == activeProfileName && executionModesSelectable != false ? executionModeOptions : []
    }

    /// Older servers retain the long-press menu but do not gain a new composer control.
    public var newChatComposerExecutionModes: [ExecutionModeOption] {
        executionModesSelectable == true ? newChatExecutionModes : []
    }

    public func selectNewChatExecutionMode(_ mode: ExecutionMode) {
        guard newChatExecutionModes.contains(where: { $0.mode == mode && $0.available }) else { return }
        selectedNewChatExecutionMode = mode
    }

    /// New Chat's route for `mode`. It names the profile the mode was offered for, so if the active profile changes before
    /// the chat is created the server refuses it rather than creating it in another profile.
    public func diagnosticChatRoute(_ mode: ExecutionMode, projectID: String?) -> PendingNewChatRoute {
        PendingNewChatRoute(profileName: executionModesProfile, projectID: projectID, executionMode: mode)
    }

    /// Reads the active profile's modes. An older server (404) or a failed read offers none.
    public func loadExecutionModes() async {
        let profile = activeProfileName
        let response = try? await client.executionModes()
        guard !Task.isCancelled, profile == activeProfileName else { return }
        if executionModesProfile != profile || response?.selectable == false { selectedNewChatExecutionMode = .normal }
        executionModeOptions = response?.modes ?? []
        executionModesSelectable = response?.selectable
        executionModesProfile = profile
    }

    public func clearActionError() {
        actionErrorMessage = nil
    }

    private static func normalizedSearchQuery(_ value: String) -> String {
        value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    public static func activeStreamIDs(in sessions: [SessionSummary]) -> [String] {
        normalizedStreamIDs(sessions.compactMap(\.activeStreamId))
    }

    private static func normalizedStreamIDs(_ rawStreamIDs: [String]) -> [String] {
        Array(Set(rawStreamIDs.compactMap(nonEmpty))).sorted()
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// Where a row the list adds locally goes until the next server list: the top of its
    /// pin section, since the server lists pinned rows first (TAL-306).
    private static func insertionIndex(for session: SessionSummary, in sessions: [SessionSummary]) -> Int {
        session.pinned == true ? 0 : sessions.firstIndex { $0.pinned != true } ?? sessions.endIndex
    }

    /// `archivedCount` is applied inside the same transaction as the rows so the
    /// bottom Archived entry inserts/removes with the list mutation animation.
    private func applySessions(
        _ newSessions: [SessionSummary],
        archivedCount newArchivedCount: Int?,
        animation: Animation?,
        claimCountAtStart: Int = Int.max
    ) {
        // A stop is confirmed once the server's rows no longer list its stream as live.
        stoppedStreamIDs.formIntersection(newSessions.filter { $0.isStreaming == true }.compactMap(\.activeStreamId))
        let reconciledSessions = showingStoppedRuns(reconcilingClaimedRows(
            in: newSessions,
            claimCountAtStart: claimCountAtStart
        ))

        guard let animation else {
            sessions = reconciledSessions
            archivedCount = newArchivedCount
            return
        }

        withAnimation(animation) {
            sessions = reconciledSessions
            archivedCount = newArchivedCount
        }
    }

    /// Keeps a claimed row when the list response being applied was requested
    /// before the claim: a detail's authoritative metadata wins over the row the
    /// response captured, and an inserted row the response predates is put back at
    /// the top of its pin section, newest claim first. Only a load that started after the claim
    /// already reflects it, so only then do its rows win and the record get dropped.
    private func reconcilingClaimedRows(
        in newSessions: [SessionSummary],
        claimCountAtStart: Int
    ) -> [SessionSummary] {
        removedRows = removedRows.filter { $0.value > claimCountAtStart }
        let newSessions = newSessions.filter { removedRows[$0.sessionId ?? ""] == nil }
        guard !claimedRows.isEmpty else { return newSessions }

        claimedRows = claimedRows.filter { $0.value.claim > claimCountAtStart }
        guard !claimedRows.isEmpty else { return newSessions }

        let listedIDs = Set(newSessions.compactMap(\.sessionId))
        let missingInserts = claimedRows.values
            .filter { $0.inserted && !listedIDs.contains($0.session.sessionId ?? "") }
            .sorted { $0.claim > $1.claim }
            .map(\.session)

        var reconciled = newSessions.map { session in
            guard let sessionID = session.sessionId,
                  let claimed = claimedRows[sessionID]
            else { return session }

            return claimed.session.merging(onto: session)
        }
        // Oldest claim first, each to the top of its section, so the newest ends up on top.
        for session in missingInserts.reversed() {
            reconciled.insert(session, at: Self.insertionIndex(for: session, in: reconciled))
        }
        return reconciled
    }

    /// Mirrors upstream `_sessionSearchContentPreview`: collapse whitespace and
    /// drop an empty excerpt. The text itself is shown as the server sent it,
    /// redaction markers included.
    private static func normalizedMatchPreview(_ preview: String?) -> String? {
        guard let preview else { return nil }
        let collapsed = preview.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return collapsed.isEmpty ? nil : collapsed
    }

    private func beginSessionMutation(_ sessionId: String) -> Bool {
        guard !isSwitchingActiveProfile, pendingChanges["session:\(sessionId)"] == nil else { return false }
        return mutatingSessionIDs.insert(sessionId).inserted
    }

    private func endSessionMutation(_ sessionId: String) {
        mutatingSessionIDs.remove(sessionId)
    }

    private func upsertProject(_ project: ProjectSummary) {
        guard let projectID = project.projectId, !projectID.isEmpty else { return }

        projectsGeneration += 1
        if let existingIndex = projects.firstIndex(where: { $0.projectId == projectID }) {
            projects[existingIndex] = project
        } else {
            projects.append(project)
        }
    }

    private func applyActiveProfile(
        _ response: ProfilesResponse,
        fallbackProfile: ProfileSummary? = nil,
        fallbackDefaultModel: String? = nil
    ) {
        profileOptions = response.profiles ?? profileOptions

        // Tolerant: only a present field moves the flag, so an older server
        // (or the carried-forward switch-response value) keeps today's behavior.
        if let singleProfileMode = response.singleProfileMode {
            isSingleProfileMode = singleProfileMode
        }

        // Keep the App Intents profile cache fresh so the "New Chat in <Profile>" picker
        // (#339) stays populated when the Shortcuts app resolves it in the background, where
        // a live, authenticated fetch may not be possible, then nudge the system to (re-)index
        // the parameterized App Shortcut (iOS only indexes it once its suggested values exist).
        // A nil `profiles` (field absent/undecoded) is left untouched — tolerant decoding — but
        // an explicit empty list is forwarded so `save([])` can clear a stale picker if the
        // server ever reports none.
        if !isSwitchingActiveProfile, let profiles = response.profiles {
            let changed = ProfileEntityCache.shared.save(profiles, publisherID: server.absoluteString)
            PlatformHooks.refreshProfileShortcuts(changed)
        }

        let profileName = response.effectiveDefaultProfileName
        let profile = response.profile(matching: profileName) ?? fallbackProfile

        if (activeProfileName != nil && activeProfileName != profileName) || isSwitchingActiveProfile {
            resourceGeneration += 1
            isPerformingBulkAction = false

            pendingChanges = [:]
            mutatingSessionIDs = []
            claimedRows = [:]
            removedRows = [:]
            refusedSessionRemovalIDs = []
            metadataVersions = [:]
            resourceCacheContext = UUID()
            resourceCacheVersions = [:]
            // A read from the other profile cannot verify a chat opened after the switch.
            openVerification = nil
            dismissArchiveUndo()
            loadGeneration += 1
            projectsGeneration += 1
        }
        activeProfileName = profileName
        activeProfileDisplayName = response.displayName(for: profileName)
            ?? profile?.displayName
        activeProfileModel = Self.nonEmpty(profile?.model) ?? Self.nonEmpty(fallbackDefaultModel)
        activeProfileProvider = Self.nonEmpty(profile?.provider)
    }

    public var botChatWidgetAvatarPaths: [String: String] {
        Dictionary(profileOptions.compactMap { profile in
            guard let name = profile.normalizedName, let path = profile.botChatAvatarPath else { return nil }
            return (name, path)
        }, uniquingKeysWith: { first, _ in first })
    }

    /// The foreground app fetches protected avatars and shares only downsampled image bytes with WidgetKit.
    public func refreshBotChatWidgetAvatars(_ paths: [String: String]) async {
        let cache = ProfileEntityCache.shared
        let publisher = server.absoluteString
        var images = cache.botChatAvatars(publisherID: publisher)
        for (name, path) in paths {
            guard !Task.isCancelled else { return }
            if let data = try? await client.profileAvatarData(from: path),
               let thumbnail = await ImagePreviewDownsampler.uploadImage(from: data, maxPixelSize: 144) {
                images[name] = thumbnail.data
            }
        }
        guard !Task.isCancelled else { return }
        cache.saveBotChatAvatars(images, publisherID: publisher)
    }

    private func removeConfirmedRows(_ ids: [String], clearTranscript: Bool = false, modelContext: ModelContext?) {
        guard !ids.isEmpty else { return }
        let removedIDs = Set(ids)
        for id in removedIDs {
            claimCount += 1
            removedRows[id] = claimCount
            refusedSessionRemovalIDs.remove(id)
            claimedRows.removeValue(forKey: id)
            selectedSessionsByID.removeValue(forKey: id)
            if clearTranscript { resourceCacheVersions[id] = UUID() }
        }
        sessions.removeAll { $0.sessionId.map(removedIDs.contains) == true }
        if let modelContext {
            do {
                try writeCacheIfCurrent {
                    if clearTranscript { try CacheStore.clearCache(for: server, sessionIDs: ids, in: modelContext) }
                    else { try CacheStore.cacheSessions(sessions, serverURL: server, in: modelContext) }
                }
            }
            catch { cacheErrorMessage = error.localizedDescription }
        }
    }

    private func changeSession(
        _ session: SessionSummary,
        label: String,
        title: String? = nil,
        pinned: Bool? = nil,
        removing: Bool = false,
        moving: Bool = false,
        clearTranscript: Bool = false,
        offerUndo: Bool = false,
        modelContext: ModelContext? = nil,
        animation: Animation? = nil,
        reload: Bool = true,
        confirmed: () -> Void = {},
        operation: (String) async throws -> Void
    ) async -> Bool {
        guard let id = Self.nonEmpty(session.sessionId) else {
            actionErrorMessage = String(localized: "The server did not provide a session ID.")
            return false
        }
        guard beginSessionMutation(id) else { return false }
        let scope = resourceGeneration
        var released = false
        defer { if !released && scope == resourceGeneration { endSessionMutation(id) } }
        var removalReconciled = false
        let changed = await changeResource(key: "session:\(id)", label: label, title: title, pinned: pinned, releaseAfterWrite: offerUndo, reconcileFailure: pinned != nil || removing, isMoving: moving, removing: removing, awaitsSessionSnapshot: reload && !offerUndo) {
            try await operation(id)
        } confirmed: { _ in
            self.metadataVersions[id, default: 0] += 1
            if removing { self.removeConfirmedRows([id], clearTranscript: clearTranscript, modelContext: modelContext) }
            confirmed()
            if offerUndo {
                self.endSessionMutation(id)
                released = true
                self.offerArchiveUndo(for: id)
            }
        } reconcile: { committed in
            if !reload && committed { return true }
            if removing, clearTranscript, !committed {
                // The sidebar excludes archived chats, so only detail can confirm deletion.
                let deleted: Bool
                do {
                    _ = try await self.client.session(id: id, includeMessages: false, messageLimit: nil)
                    deleted = false
                } catch APIError.http(statusCode: 404, body: _) {
                    deleted = true
                } catch {
                    guard scope == self.resourceGeneration,
                          ServerCacheGeneration.current(for: self.server) == self.cacheGeneration else { return false }
                    // Restore display, but block another write until a fresh list reconciles.
                    self.refusedSessionRemovalIDs.insert(id)
                    self.pendingChanges["session:\(id)"]?.removing = false
                    return false
                }
                guard scope == self.resourceGeneration,
                      ServerCacheGeneration.current(for: self.server) == self.cacheGeneration else { return false }
                if deleted {
                    self.removeConfirmedRows([id], clearTranscript: true, modelContext: modelContext)
                    removalReconciled = true
                } else {
                    self.refusedSessionRemovalIDs.insert(id)
                }
                // Detail settled the outcome even if the sidebar refresh fails.
                self.pendingChanges["session:\(id)"]?.snapshotClaim = nil
                _ = await self.load(modelContext: modelContext, animation: animation)
                return true
            }
            let loaded = await self.load(modelContext: modelContext, animation: animation)
            if loaded, scope == self.resourceGeneration, removing, !committed, !self.sessions.contains(where: { $0.sessionId == id }) {
                self.removeConfirmedRows([id], clearTranscript: clearTranscript, modelContext: modelContext)
                removalReconciled = true
            }
            return loaded
        }
        return scope == resourceGeneration
            && ServerCacheGeneration.current(for: server) == cacheGeneration
            && (changed || removalReconciled)
    }

    private func changeResource<Result>(
        key: String,
        label: String,
        title: String? = nil,
        color: String? = nil,
        pinned: Bool? = nil,
        releaseAfterWrite: Bool = false,
        reconcileFailure: Bool = false,
        isMoving: Bool = false,
        removing: Bool = false,
        awaitsSessionSnapshot: Bool = false,
        operation: () async throws -> Result,
        confirmed: (Result) -> Void,
        reconcile: (Bool) async -> Bool
    ) async -> Bool {
        #if DEBUG
        cacheWorkCount += 1
        defer { cacheWorkCount -= 1 }
        #endif
        guard !isViewingCachedData, !isSwitchingActiveProfile, pendingChanges[key] == nil else { return false }
        let scope = resourceGeneration
        let change = PendingResourceChange(label: label, title: title, color: color, pinned: pinned, isMoving: isMoving, removing: removing)
        pendingChanges[key] = change
        if removing { refusedSessionRemovalIDs.remove(String(key.dropFirst("session:".count))) }
        actionErrorMessage = nil
        lastError = nil
        defer {
            if pendingChanges[key]?.id == change.id,
               pendingChanges[key]?.requiresRefresh != true,
               pendingChanges[key]?.snapshotClaim == nil {
                pendingChanges.removeValue(forKey: key)
            }
        }
        do {
            let result = try await operation()
            guard scope == resourceGeneration, ServerCacheGeneration.current(for: server) == cacheGeneration,
                  pendingChanges[key]?.id == change.id else { return false }
            confirmed(result)
            if awaitsSessionSnapshot {
                claimCount += 1
                pendingChanges[key]?.snapshotClaim = claimCount
            }
            if releaseAfterWrite { pendingChanges.removeValue(forKey: key) }
            let loaded = await reconcile(true)
            guard scope == resourceGeneration else { return false }
            if !loaded, !releaseAfterWrite { pendingChanges[key]?.requiresRefresh = true }
            return true
        } catch {
            guard scope == resourceGeneration, ServerCacheGeneration.current(for: server) == cacheGeneration,
                  pendingChanges[key]?.id == change.id else { return false }
            // A lost creation acknowledgement needs reconciliation before another non-idempotent attempt.
            let refused: Bool
            if let error = error as? APIError {
                switch error {
                case .unauthorized, .invalidServerURL, .blocked: refused = true
                case .http(let status, _): refused = (400..<500).contains(status) && status != 408
                default: refused = false
                }
            } else { refused = error is SessionMoveWhileStreamingError || (removing && error is ResourceMutationError) }
            if removing, refused { refusedSessionRemovalIDs.insert(String(key.dropFirst("session:".count))) }
            if removing, !refused {
                claimCount += 1
                pendingChanges[key]?.snapshotClaim = claimCount
            }
            let loaded: Bool
            if refused || !reconcileFailure { loaded = true } else { loaded = await reconcile(false) }
            guard scope == resourceGeneration else { return false }
            if !loaded { pendingChanges[key]?.requiresRefresh = true }
            if !APIError.isCancellation(error) {
                lastError = error
                actionErrorMessage = error.localizedDescription
            }
            return false
        }
    }

}

/// A just-archived chat the list can restore (TAL-443).
public struct SessionArchiveUndo: Equatable, Sendable {
    public let sessionID: String
    /// The last undo attempt failed; the toast offers Try Again.
    public internal(set) var undoFailed = false
    let offer: Int
}

/// The query and project a remote search answered; its result shows only for the same pair.
private struct RemoteSearchScope: Equatable {
    let query: String
    let projectID: String?
}

/// Submitted display values, never server metadata or inputs to grouping/filtering.
public struct PendingResourceChange: Equatable, Sendable {
    public let id = UUID()
    public let label: String
    public let title: String?
    public let color: String?
    public var pinned: Bool? = nil
    var isMoving = false
    public var removing = false
    public internal(set) var requiresRefresh = false
    var snapshotClaim: Int? = nil
    public var status: String { String(localized: "Pending: \(label)") }
}

#if DEBUG
extension SessionListViewModel: UITestCacheOwner {
    public var hasCacheWorkInFlight: Bool {
        cacheWorkCount > 0 || refreshQueue.hasReloadInFlight || profileRefreshQueue.hasReloadInFlight
    }
}
#endif

/// A Settings source display choice the list shows before the server's list answers it (TAL-3122).
private struct SourceDisplayOverride {
    let change: SidebarSourceDisplayChange
    /// The load generation when its write settled; a successful load started after it carries the server's answer.
    let settledAtLoad: Int?
}

/// TAL-3122: the list's groups and whether the server drives them, cached so an offline or cold paint shows them.
struct SessionSidebarLayout: Codable {
    let groups: [SessionSidebarGroup]?
    let sourceDisplayIsServerDriven: Bool
}
