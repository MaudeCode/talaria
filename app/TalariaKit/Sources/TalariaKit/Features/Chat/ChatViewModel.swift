import Foundation
import AVFoundation
import Observation
import SwiftData

@MainActor
@Observable
public final class ChatViewModel {
    static let messagePageLimit = 50
    @ObservationIgnored var readTranscriptCache = { (server: URL, sessionID: String, profile: String, context: ModelContext) in
        try CacheStore.cachedTranscriptWindow(serverURL: server, sessionID: sessionID, in: context,
                                             legacyLimit: messagePageLimit, reactionProfile: profile)
    }

    private struct SessionLoadWaiter {
        let requestGeneration: Int
        let continuation: CheckedContinuation<Void, Never>
    }

    public private(set) var messages: [ChatMessage] = [] {
        didSet {
            let populated = !messages.isEmpty
            if hasMessages != populated { hasMessages = populated }
            noteExcerptChanges()
            recomputeDisplayedTranscriptMessages()
        }
    }
    /// TAL-1242: bumped when the message list or any message's folded excerpt changes, so the transcript keeps the
    /// reader's place on that integer instead of mapping every message on each streaming tick.
    public private(set) var excerptRevision = 0
    private struct ExcerptKey: Equatable {
        let display: String?
        let finalAnswer: String?
        init(_ message: ChatMessage) {
            display = message.displayExcerpt
            finalAnswer = message.activityScene?.finalAnswerExcerpt
        }
    }
    @ObservationIgnored private var excerptKeys: [ExcerptKey] = []

    /// Compares in place against the last excerpts (no `oldValue`, which would copy the array on every tick write)
    /// and allocates only when one changed.
    private func noteExcerptChanges() {
        let unchanged = excerptKeys.count == messages.count
            && messages.indices.allSatisfy { excerptKeys[$0] == ExcerptKey(messages[$0]) }
        guard !unchanged else { return }
        excerptKeys = messages.map(ExcerptKey.init)
        excerptRevision &+= 1
    }
    /// Layout reads message presence without observing each streamed content update.
    public private(set) var hasMessages = false
    /// Memoized transcript mapping. Structural changes rebuild it; paced content
    /// flushes replace only the active transcript row.
    public private(set) var displayedTranscriptMessages: [TranscriptMessage] = []
#if DEBUG
    @ObservationIgnored private(set) var displayedTranscriptRecomputeCount = 0
    /// Loads parked until the pending send finishes; tests wait on it instead of draining the main actor.
    var messageSendWaiterCount: Int { messageSendWaiters.count }
#endif
    public private(set) var isLoading = false
    public private(set) var isLoadingOlderMessages = false
    public private(set) var isStartingChat = false
    public var isSubmittingMessage: Bool { isStartingChat || isSendingVoiceNote || isEditingMessage || isRegeneratingMessage }
    @ObservationIgnored private var sendOwnershipGeneration = 0
    @ObservationIgnored private var isStartingMessageSend = false
    @ObservationIgnored private var pendingFirstMessageID: String?
    @ObservationIgnored private var messageSendWaiters: [CheckedContinuation<Void, Never>] = []
    @ObservationIgnored private var sessionLoadRequestGeneration = 0
    @ObservationIgnored private var latestSettledSessionLoadRequestGeneration = 0
    @ObservationIgnored private var latestHandledSessionLoadFailureGeneration = 0
    @ObservationIgnored private var activeSessionLoadRequestGenerations: Set<Int> = []
    @ObservationIgnored private var sessionLoadWaiters: [SessionLoadWaiter] = []
    @ObservationIgnored private var joinableSessionLoad: Task<Void, Never>?
    /// TAL-839: the transcript request a chat open sends before its appearance completes, kept for its first load.
    private struct InitialTranscriptPrefetch: Sendable {
        let task: Task<SessionResponse, Error>
        let streamIDs: [String?]
    }
    @ObservationIgnored private var initialTranscriptPrefetch: InitialTranscriptPrefetch?
    /// True while a recorded voice note is being transcribed, uploaded, and sent.
    /// Spans all three steps so the composer can show progress and disable input.
    public private(set) var isSendingVoiceNote = false
    public private(set) var isForkingMessage = false
    public private(set) var isEditingMessage = false
    public private(set) var isRegeneratingMessage = false
    public private(set) var isCompressingSession = false
    /// TAL-1006: the server's start of this view's manual compression job.
    private var manualCompressionStartedAt: Date?
    /// TAL-1006: the open compression span the run status chip shows: the manual job's, else the live run's.
    public var compressionStartedAt: Date? { manualCompressionStartedAt ?? streamCoordinator.compressionStartedAt }
    public private(set) var isCancellingStream = false
    public private(set) var isViewingCachedData = false
    public var activeStreamID: String? { streamCoordinator.activeStreamID }
    private var cachedRunStatus: RunStatus?
    @ObservationIgnored private weak var runStatusCacheContext: ModelContext?
    public var runStatus: RunStatus? { isViewingCachedData ? cachedRunStatus : streamCoordinator.runStatus }
    public var hasServerRunStatus: Bool { isViewingCachedData ? cachedRunStatus != nil : streamCoordinator.hasServerRunStatus }
    /// TAL-426: the actions the server allows for each pending steer, by steer id (its hint row's message id).
    public private(set) var pendingSteerActions: [String: PendingSteer.Actions] = [:]
    /// Pending steers with an Edit, Cancel or Send now request in flight: their actions wait for it.
    public private(set) var steerActionsInFlight = Set<String>()
    /// Text a steer gave back to the composer (Edit, or a Stop of this device's steer); the view appends and takes it.
    public private(set) var returnedComposerTexts: [String] = []
    /// Steers taken or withdrawn: a replayed frame or an older session load never brings one back.
    private var closedSteerIDs = Set<String>()
    /// This device's steers whose POST has not answered yet: the server cannot list them, so a reload keeps their rows.
    private var steerRequestsInFlight = Set<String>()
    /// Counts each change to a pending row here; a session load fetched before a change never undoes it.
    private var steerChangeCount = 0
    /// Counts the stream's `notices` frames, so a load fetched before one never restores the older list (TAL-831).
    @ObservationIgnored private var noticesChangeCount = 0
    private var steerChangedAt: [String: Int] = [:]
    /// A session load reconciled the pending rows with `pending_steers`, so a snapshot merge adds no pending row of its own.
    private var hasAppliedServerPendingSteers = false
    private var ownSteers: OwnSteerStore { OwnSteerStore(defaults: userDefaults) }
    /// The stream the server last reported a background result started (`active_turn_origin`, TAL-460).
    private var backgroundTurnStreamID: String?
    /// The running turn was started by a background result, not by the user.
    public var isBackgroundTurnActive: Bool { backgroundTurnStreamID != nil && backgroundTurnStreamID == activeStreamID }
    public var activeStreamRecoveryState: ActiveStreamRecoveryState { streamCoordinator.recoveryState }
    public var activeRunStartedAt: Date? { streamCoordinator.activeRunStartedAt }
    public var liveTokensPerSecond: Double? { streamCoordinator.liveTokensPerSecond }
    public private(set) var errorMessage: String?
    public private(set) var streamWarningMessage: String?
    public private(set) var sendErrorMessage: String? {
        didSet {
            // Every other writer takes ownership of the banner, so stream recovery
            // can no longer retract it. Identity, not matching text: a send that
            // fails the same way as the recovery attempt is still its own error.
            ownsSendErrorForRecovery = false
        }
    }
    private var ownsSendErrorForRecovery = false
    public private(set) var messageActionErrorMessage: String?
    /// An edit or regenerate the server held for confirmation (TAL-929); `confirmDeepTruncate` resends it.
    public private(set) var deepTruncateConfirmation: DeepTruncateConfirmation?
    public private(set) var modelSwitchConfirmation: ModelSwitchConfirmation?
    /// `/clear` waits on this confirmation before it clears the session on the server (TAL-848).
    public private(set) var isConfirmingClear = false
    /// The server's clear marker from the last load; an unknown `/clear` outcome compares a reread with it.
    @ObservationIgnored private var loadedClearGeneration: String?
    /// TAL-1484: the row the "New since you left" rule sits above, from this visit's first server read. Later reads never
    /// move it, so a reply that arrives while the chat is open is not new; nil shows no rule.
    public private(set) var unreadFromMessageID: String?
    /// A server read applied this visit, so what the chat shows is the server's and can be reported viewed.
    public private(set) var hasReadServerTranscript = false
    @ObservationIgnored private var hasReportedViewed = false
    /// The outstanding `POST /api/session/clear`; sends and loads wait for it so it never overtakes newer input.
    @ObservationIgnored private var clearConversationTask: Task<ClearConversationOutcome, Never>?
    /// Counts `/clear`s; a history page read before the latest one carries rows it removed.
    @ObservationIgnored private var transcriptClearCount = 0
    @ObservationIgnored private var offeredOwnerModelConfirmation: ModelSwitchConfirmation?

    public var ownerModelChangeMessage: String? {
        switch ownerAttachment?.modelChange?.state {
        case "deferred": String(localized: "The model will change after the current response finishes.")
        case "refused": ownerAttachment?.modelChange?.message
        default: nil
        }
    }
    /// The last loaded detail's `confirms_deep_truncate`: a detail without it is an older server's, which cuts at once.
    private var serverConfirmsDeepTruncate = false
    private(set) var cacheErrorMessage: String?
    public private(set) var lastError: Error?
    /// The latest queued send that failed; ChatView forwards its error to `onAPIError` (TAL-150).
    public private(set) var queuedSendFailure: ChatSendFailure?
    public private(set) var displayTitle: String
    public private(set) var listeningMessageID: String?
    public private(set) var streamingScrollTrigger = 0
    /// Bumped when a cache-first cold open (#289) finishes reconciling the network
    /// transcript over the instantly-rendered cached one. The richer server content
    /// (tool-call / reasoning cards, content parts) is taller than the lighter cached
    /// render, so the view re-pins to the bottom on this token *without* animation —
    /// otherwise the height growth produces a visible scroll jump.
    public private(set) var cacheFirstReconcileScrollToken = 0
    private var hasPrimedInitialCachedMessages = false
    /// The selected list row's server run state (TAL-250): a provisional hint for
    /// the first paint, never authority to adopt, resend or settle a run.
    private let selectedRowIsStreaming: Bool?
    private let selectedRowActiveStreamID: String?
    /// True from the first paint until the first session load answers, unless the
    /// selected row reported the session idle.
    private var isConfirmingRunState = false
    /// A populated transcript's pending load already owns its freshness check, including silent reconciliation.
    public var showsRunStateCheck: Bool {
        isConfirmingRunState && activeStreamID == nil && !isSubmittingMessage && !isReconcilingPopulatedTranscript
    }
    private var isReconcilingPopulatedTranscript: Bool { isLoading && hasMessages }
    /// Loads started by pull-to-refresh; the system refresh spinner covers them.
    private var userRefreshLoadGenerations: Set<Int> = []
    /// Loads belonging to the current send/response reconcile silently, even if they outlive it.
    private var routineReconciliationLoadGenerations: Set<Int> = []
    /// Invalidates a delayed freshness pill when send/response work supersedes it, even if that work finishes fast.
    public private(set) var transcriptSyncPresentationGeneration = 0
    /// Opening and refreshing a populated transcript shows freshness; routine response work does not.
    public var isSyncingTranscript: Bool {
        isReconcilingPopulatedTranscript && userRefreshLoadGenerations.isEmpty
            && !isSubmittingMessage && activeStreamID == nil
            && (activeSessionLoadRequestGenerations.isEmpty
                || !activeSessionLoadRequestGenerations.subtracting(routineReconciliationLoadGenerations).isEmpty)
    }
    @ObservationIgnored private var pendingStreamingScrollTriggerTask: Task<Void, Never>?
    @ObservationIgnored private var pendingAssistantTokenText = ""
    @ObservationIgnored private var pendingReasoningText = ""
    @ObservationIgnored private var pendingReasoningTitles: [String] = []
    /// TAL-2332: the activity group of the reasoning buffered in `pendingReasoningText`.
    @ObservationIgnored private var pendingReasoningGroupID: String?
    @ObservationIgnored private var pendingReasoningDisclosureKey: String?
    @ObservationIgnored private var pendingStreamingContentFlushTask: Task<Void, Never>?
    @ObservationIgnored private var isDeferringTranscriptMapping = false
    private(set) var completedToolCallGroups: [ToolCallGroup] = []
    private var completedToolCallGroupLookup = ToolCallGroupAnchorLookup()
    private(set) var completedReasoningGroups: [ReasoningGroup] = [] {
        didSet { recomputeDisplayedReasoningGroups() }
    }
    private(set) var archivedAssistantActivity: [String: [AssistantActivityRow]] = [:]
    /// Earlier scene rows paged from the server for long completed turns, keyed by the turn's anchor.
    public private(set) var earlierSceneRows: [String: [AssistantActivitySceneRow]] = [:]
    /// A turn's earlier-rows read the reader started: `.loading` while it pages, `.failed` until the next tap. TAL-1975.
    private var earlierSceneRowsLoadStates: [String: EarlierSceneRowsLoadState] = [:]
    /// Memoized reasoning cards (TAL-855): derived when the messages, their offset or the archived groups change,
    /// and assigned only when the cards differ, so stream ticks and keystrokes leave them alone.
    public private(set) var displayedReasoningGroups: [ReasoningGroup] = []
    private var reasoningGroupsByAnchorID: [String?: [ReasoningGroup]] = [:]
#if DEBUG
    @ObservationIgnored private(set) var displayedReasoningGroupsUpdateCount = 0
#endif
    public func reasoningGroupsForAnchor(_ anchorMessageID: String?) -> [ReasoningGroup] {
        reasoningGroupsByAnchorID[anchorMessageID] ?? []
    }
    public func completedToolCallGroupsForAnchor(_ anchorMessageID: String?) -> [ToolCallGroup] {
        completedToolCallGroupLookup.groups(anchorMessageID: anchorMessageID)
    }
    public func archivedActivityRowsForAnchor(_ anchorMessageID: String?) -> [AssistantActivityRow] {
        anchorMessageID.flatMap { archivedAssistantActivity[$0] } ?? []
    }

    public func earlierSceneRows(for transcriptMessage: TranscriptMessage) -> [AssistantActivitySceneRow] {
        earlierSceneRows[Self.earlierSceneRowsKey(transcriptMessage)] ?? []
    }

    /// The earlier-steps control's state. `KanbanCardDetailLoadState` carries Kanban-only cases, so this stays its own.
    public enum EarlierSceneRowsLoadState: Equatable, Sendable {
        case idle, loading, failed
    }

    public func earlierSceneRowsLoadState(for transcriptMessage: TranscriptMessage) -> EarlierSceneRowsLoadState {
        earlierSceneRowsLoadStates[Self.earlierSceneRowsKey(transcriptMessage)] ?? .idle
    }

    /// Paged rows belong to one server turn: a regenerated reply at the same position is a new turn id, so it never
    /// picks up the previous answer's rows. Only an unstamped (older-server) row falls back to its anchor.
    private static func earlierSceneRowsKey(_ transcriptMessage: TranscriptMessage) -> String {
        TranscriptTurnClassifier.assistantTurnKey(for: transcriptMessage.message) ?? transcriptMessage.anchorID
    }

    /// Pages a completed turn's omitted scene rows (the server sends only the tail) until the scene is complete.
    public func loadEarlierSceneRows(for transcriptMessage: TranscriptMessage) async {
        guard let sessionID,
              let scene = transcriptMessage.message.activityScene,
              scene.activityRowsOffset > 0
        else { return }
        let key = Self.earlierSceneRowsKey(transcriptMessage)
        guard earlierSceneRows[key] == nil, earlierSceneRowsLoadStates[key] != .loading else { return }
        earlierSceneRowsLoadStates[key] = .loading
        let displayGeneration = reasoningDisplayGeneration
        let showingReasoning = showsReasoning
        var rows: [AssistantActivitySceneRow] = []
        var before = scene.activityRowsOffset
        do {
            while before > 0 {
                let page = try await client.anchorSceneRows(
                    sessionID: sessionID,
                    messageRef: scene.activitySceneRef,
                    messageIndex: messagesOffset + transcriptMessage.loadedIndex,
                    before: before
                )
                guard page.start < before, !page.rows.isEmpty else { break }
                rows = page.rows + rows
                before = page.start
            }
            earlierSceneRowsLoadStates[key] = nil
            guard displayGeneration == reasoningDisplayGeneration, showingReasoning == showsReasoning else { return }
            earlierSceneRows[key] = rows
        } catch {
            // The control says it failed and offers Retry; the chat-wide error would hide behind the transcript.
            earlierSceneRowsLoadStates[key] = .failed
        }
    }

    /// TAL-1965: a decision review for its transcript card.
    public func decisionReview(id: String) async throws -> DecisionReview {
        try await client.decisionReview(id: id)
    }

    /// TAL-1965: a `decision_review` event moves the composer chip's progress in place; a review that stopped being open
    /// rereads the session, whose `decision_review` names the newest one still open.
    public func handleDecisionReviewEvent(_ event: DecisionReviewEvent, modelContext: ModelContext? = nil) async {
        guard event.sessionId == sessionID else { return }
        if event.status == .open, let shown = sessionDecisionReview, shown.reviewId == event.reviewId {
            sessionDecisionReview = DecisionReviewRef(reviewId: shown.reviewId, title: shown.title, progress: event.progress)
        } else if event.status != .open || sessionDecisionReview == nil {
            await handleSessionsChange(.changed(reason: "decision_review", sessionID: event.sessionId), modelContext: modelContext)
        }
    }

    /// TAL-1997: the read-only view of a `terminal_open` card's terminal in this session; nil before a session loads.
    public func terminalFollowModel(_ reference: TerminalRef) -> TerminalFollowModel? {
        sessionID.map { TerminalFollowModel(sessionID: $0, reference: reference, client: client) }
    }

    /// TAL-331: the whole result of a scene tool row the server clipped (`ToolCall.resultTruncated`).
    public func fullToolResult(toolCallID: String) async throws -> ToolResultResponse {
        // A clipped row only comes from a loaded session; without one there is no result to fetch.
        guard let sessionID else { throw APIError.http(statusCode: 404, body: nil) }
        return try await client.toolResult(sessionID: sessionID, toolCallID: toolCallID)
    }

    /// The message array and its absolute offset describe one layout window.
    /// Keep observers on the previous mapping until both have their final values.
    private func withDeferredTranscriptMapping(_ update: () -> Void) {
        let wasDeferring = isDeferringTranscriptMapping
        let previousMessages = messages
        let previousOffset = messagesOffset
        let previousReasoningGroups = completedReasoningGroups
        isDeferringTranscriptMapping = true
        defer {
            isDeferringTranscriptMapping = wasDeferring
            if !wasDeferring {
                if messages != previousMessages || messagesOffset != previousOffset {
                    recomputeDisplayedTranscriptMessages()
                } else if completedReasoningGroups != previousReasoningGroups {
                    recomputeDisplayedReasoningGroups()
                }
            }
        }
        update()
    }

    private func recomputeDisplayedTranscriptMessages() {
        guard !isDeferringTranscriptMapping else { return }
#if DEBUG
        displayedTranscriptRecomputeCount += 1
#endif
        displayedTranscriptMessages = Self.transcriptMessages(
            from: messages,
            messageOffset: messagesOffset
        )
        recomputeDisplayedReasoningGroups()
    }

    private func recomputeDisplayedReasoningGroups() {
        guard !isDeferringTranscriptMapping else { return }
        let groups = Self.reasoningDisplayGroups(
            messages: messages,
            messageOffset: messagesOffset,
            archivedGroups: completedReasoningGroups
        )
        guard groups != displayedReasoningGroups else { return }
#if DEBUG
        displayedReasoningGroupsUpdateCount += 1
#endif
        displayedReasoningGroups = groups
        reasoningGroupsByAnchorID = Dictionary(grouping: groups, by: \.anchorMessageID)
    }
    /// TAL-833: the standing `/goal` every session detail carries; nil hides its chip.
    public private(set) var sessionGoal: SessionGoal?
    /// TAL-1965: the session's newest open decision review; nil hides its composer chip.
    public private(set) var sessionDecisionReview: DecisionReviewRef?
    public private(set) var screen: AgentScreen?
    /// The server's display choice, with only this user's write shown optimistically.
    public var showsReasoning: Bool { requestedReasoningDisplay ?? serverShowsReasoning ?? true }
    private var serverShowsReasoning: Bool?
    private var requestedReasoningDisplay: Bool?
    @ObservationIgnored private var reasoningDisplayWrite: Task<ReasoningStatusResponse, Error>?
    @ObservationIgnored private var reasoningDisplayGeneration = 0
    @ObservationIgnored private var reasoningDisplayReadFloor = 0
    /// Mirrors the list-row merge rule: the server's `read_only` replaces the
    /// seeded flag; a detail that omits it keeps it. A load passes the notices count it fetched at.
    private func applyReadOnlyState(from session: SessionDetail?, noticesChangesAtFetch: Int? = nil, connectionChangesAtFetch: Int? = nil, sessionReadGeneration: Int? = nil) {
        if let session, let rowAccess = accessPendingVerification {
            // A detail naming another session leaves this one locked: the list opens that session instead.
            guard session.sessionId == nil || session.sessionId == sessionID else { return }
            accessPendingVerification = nil
            isSessionReadOnly = rowAccess.readOnly
            canBranch = rowAccess.canBranch
        }
        if let session {
            serverRefreshAfter = session.refreshAfter
            ownerAttachment = session.ownerAttachment
            if session.ownerAttachment == nil || session.profile != nil { reactionOwnerProfile = session.profile }
            if let floor = pendingOwnerReasoningSelection?.readFloor, requestedOwnerReasoningEffort != nil,
               session.sessionId == sessionID, sessionReadGeneration.map({ $0 > floor }) ?? true {
                pendingOwnerReasoningSelection = nil
            }
            if let sessionID {
                pendingActionCoordinator.applyOwnerConnection(session.ownerAttachment, sessionID: sessionID, changesAtFetch: connectionChangesAtFetch)
            }
            presentOwnerModelConfirmation()
            executionMode = session.executionMode
            serverPlaceLabel = session.placeLabel
        }
        if let show = session?.showReasoning,
           sessionReadGeneration.map({ $0 > reasoningDisplayReadFloor }) ?? true {
            serverShowsReasoning = show
            if reasoningDisplayWrite == nil { requestedReasoningDisplay = nil }
        }
        if let readOnly = session?.readOnly { isSessionReadOnly = readOnly }
        if let canBranch = session?.canBranch { self.canBranch = canBranch }
        if let assistantName = session?.assistantName { self.assistantName = assistantName }
        if let notices = session?.notices, noticesChangesAtFetch.map({ $0 == noticesChangeCount }) ?? true {
            sessionNotices = notices
        }
        sessionGoal = session?.goal
        sessionDecisionReview = session?.decisionReview
        // Full detail can remove the Screen. Partial mutation and terminal envelopes leave it alone.
        if sessionReadGeneration != nil || session?.screen != nil {
            screen = session?.screen
        }
        if let session, session.statesEnabledToolsets, toolsetsWriteTask == nil {
            sessionToolsets = SessionToolsets(names: session.enabledToolsets)
        }
        // A detail relabels the workspace it reports, so a registry rename shows on the next load (TAL-303).
        if let workspace = session?.workspace, workspace == serverWorkspacePath {
            serverWorkspaceName = session?.workspaceName
        }
    }
    /// The chat this one was branched from (TAL-454); nil shows no link.
    public private(set) var branchedFrom: SessionBranchLink?
    private func applyBranchedFrom(from session: SessionDetail?, modelContext: ModelContext?) {
        branchedFrom = session?.branchedFrom
        guard let session, let modelContext, ownsCurrentCache else { return }
        do {
            try CacheStore.cacheBranchedFrom(branchedFrom, session: SessionSummary(from: session), serverURL: server, in: modelContext)
        } catch {
            cacheErrorMessage = error.localizedDescription
        }
    }
    /// TAL-1458: the file the companion page shows. Kept per session in memory, so the chat a size-class change
    /// rebuilds (closing and opening the iPhone Duo) shows the same page.
    public private(set) var companionFocus = ChatCompanionFocus() {
        didSet { if let key = companionMemoryKey { Self.companionMemory[key] = companionFocus } }
    }
    private static var companionMemory: [String: ChatCompanionFocus] = [:]
    /// Signing out of a server forgets its pages; hosted tests, which share one process, forget all of them.
    public static func forgetCompanionPages(for server: URL? = nil) {
        guard let server else { return companionMemory = [:] }
        companionMemory = companionMemory.filter { !$0.key.hasPrefix("\(server.absoluteString)|") }
    }
    private var companionMemoryKey: String? { Self.companionMemoryKey(server: server, sessionID: sessionID) }
    private static func companionMemoryKey(server: URL, sessionID: String?) -> String? {
        sessionID.map { "\(server.absoluteString)|\($0)" }
    }
    public func pinCompanionFile(_ path: String) { companionFocus.pin(path, runID: activeStreamID) }
    public func followCompanionFocus() { companionFocus.resumeFollowing() }
    public func showCompanionBrowser(at path: String?) { companionFocus.browserPath = path }
    /// TAL-1478: a tool card's result or the turn's changes on the page, pinning it until Follow or the next run.
    public func showOnCompanionPage(_ shown: ChatCompanionFocus.Shown) { companionFocus.show(shown, runID: activeStreamID) }
    public func companionPageBack() { companionFocus.back() }
    public func setCompanionPageHidden(_ isHidden: Bool) { companionFocus.isHidden = isHidden }
    /// The cached link paints with the cached transcript; a failed read shows none.
    private func restoreCachedBranchedFrom(sessionID: String, modelContext: ModelContext) {
        branchedFrom = try? CacheStore.cachedBranchedFrom(serverURL: server, sessionID: sessionID, in: modelContext)
    }
    private(set) var liveAssistantActivity = AssistantActivityTimeline() {
        // TAL-1478: a call shown on the companion page takes each update the stream brings, drawn or not.
        didSet {
            guard let id = companionFocus.shownToolCallID,
                  let call = liveAssistantActivity.toolCalls.last(where: { $0.id == id }),
                  companionFocus.shown != .toolResult(call) else { return }
            companionFocus.show(.toolResult(call), runID: activeStreamID)
        }
    }
    public var liveActivityRows: [AssistantActivityRow] { liveAssistantActivity.rows }
    public var liveToolCalls: [ToolCall] { liveAssistantActivity.toolCalls }
    public var liveReasoningText: String { liveAssistantActivity.reasoningText }
    public private(set) var streamingAssistantMessageID: String?
    public private(set) var toolCallAnchorMessageID: String?
    public private(set) var reasoningAnchorMessageID: String?
    private(set) var messagesOffset = 0 {
        didSet { recomputeDisplayedTranscriptMessages() }
    }
    @ObservationIgnored private var recentMessagesOffset: Int?
    @ObservationIgnored private var recentHasOlderMessages = false
    public private(set) var hasOlderMessages = false
    @ObservationIgnored private var promptCacheRefreshGeneration = 0
    public private(set) var contextWindowSnapshot: ContextWindowSnapshot? {
        // A newer session or metering snapshot supersedes an in-flight cache read.
        didSet { promptCacheRefreshGeneration &+= 1 }
    }
    public private(set) var responseCompletionHapticTrigger = 0
    public private(set) var responseCompletionNeedsTranscriptRefresh = false
    public private(set) var responseCompletionOutcome: ResponseCompletionOutcome = .completed
    public private(set) var modelCatalogGroups: [ModelCatalogGroup] = [] {
        didSet { recomputeSelectedModelTitle() }
    }
    public private(set) var agentCommands: [AgentCommand] = []
    public private(set) var workspaceRoots: [WorkspaceRoot] = []
    public private(set) var workspaceSuggestions: [String] = []
    public private(set) var personalitySuggestions: [String] = []
    public private(set) var skillSlashSuggestions: [SkillSlashSuggestion] = []
    public private(set) var profileOptions: [ProfileSummary] = []
    public private(set) var isSingleProfileMode = false
    public private(set) var selectedProfileName: String?
    private var confirmedReasoningEffort: String?
    private var pendingReasoningSelection: (effort: String, sessionID: String, ownership: Int, needsReadback: Bool)?
    private var pendingOwnerReasoningSelection: (effort: JSONValue, sessionID: String, ownership: Int, readFloor: Int?)?
    private var requestedReasoningEffort: String? {
        guard let pendingReasoningSelection, pendingReasoningSelection.sessionID == sessionID,
              pendingReasoningSelection.ownership == sendOwnershipGeneration else { return nil }
        return pendingReasoningSelection.effort
    }
    public private(set) var selectedReasoningEffort: String? {
        get {
            if ownerAttachment != nil {
                if let effort = requestedOwnerReasoningEffort {
                    if case .string(let level) = effort { return level }
                    return nil
                }
                return ownerAttachment?.reasoningControl?.reasoningEffort
            }
            return requestedReasoningEffort ?? confirmedReasoningEffort
        }
        set {
            confirmedReasoningEffort = newValue
            if pendingReasoningSelection != nil { pendingReasoningSelection = nil }
        }
    }
    private var requestedOwnerReasoningEffort: JSONValue? {
        guard let pendingOwnerReasoningSelection, pendingOwnerReasoningSelection.sessionID == sessionID,
              pendingOwnerReasoningSelection.ownership == sendOwnershipGeneration else { return nil }
        return pendingOwnerReasoningSelection.effort
    }
    public var isResettingOwnerReasoning: Bool { requestedOwnerReasoningEffort == JSONValue.null }

    /// The levels the effort picker lists (`effort_options` from `GET /api/reasoning`, TAL-2529).
    /// `nil` on older servers → the composer falls back to the static list (issue #18).
    public private(set) var supportedReasoningEfforts: [String]? {
        get { ownerAttachment.map { $0.reasoningControl?.effortOptions ?? [] } ?? directReasoningEfforts }
        set { directReasoningEfforts = newValue }
    }
    private var directReasoningEfforts: [String]?
    /// `supports_reasoning_effort`; `false` hides the composer effort control.
    private(set) var supportsReasoningEffort: Bool?
    /// Drops out-of-order `GET /api/reasoning` responses after rapid model switches
    /// so the gating never reflects a stale model (upstream #3750 class of bug).
    private var reasoningGatingFetchToken = 0
    public var showsReasoningEffortControl: Bool {
        if let ownerAttachment {
            return ownerAttachment.reasoningControl.map {
                $0.supportsReasoningEffort || $0.canReset || $0.reasoningEffort != nil
            } ?? false
        }
        return ReasoningEffortOption.showsEffortControl(
            supportsReasoningEffort: supportsReasoningEffort,
            supportedEfforts: supportedReasoningEfforts
        )
    }
    public private(set) var isLoadingComposerConfiguration = false
    public private(set) var isUpdatingComposerConfiguration = false
    public private(set) var composerConfigurationErrorMessage: String?
    public var pendingAttachments: [PendingAttachment] { attachmentCoordinator.composerAttachments }
    public var sessionStartupAttachments: [PendingAttachment] { attachmentCoordinator.sessionStartupAttachments }
    public var isUploadingAttachment: Bool { attachmentCoordinator.isUploadingAttachment }
    public var attachmentUploadCount: Int { attachmentCoordinator.uploadInFlightCount }
    public var attachmentUploadGeneration: Int { attachmentCoordinator.uploadStartGeneration }
    public var uploadAttachmentErrorMessage: String? { attachmentCoordinator.uploadAttachmentErrorMessage }
    public var localAttachmentPreviews: [String: [String: Data]] { attachmentCoordinator.localAttachmentPreviews }
    /// The one notice above the composer (TAL-1001); a new one replaces it.
    public private(set) var currentNotice: ChatNotice?
    /// Times each notice's level lifetime; tests drive it by hand.
    @ObservationIgnored var noticeClock: any Clock<Duration> = ContinuousClock()
    @ObservationIgnored private var noticeDismissTask: Task<Void, Never>?
    @ObservationIgnored private var serverCommands: [UUID: Task<String, Error>] = [:]
    /// The Agent's active notices for the session, oldest first (TAL-831): the server's list, from the session and the
    /// stream's `notices`.
    public private(set) var sessionNotices: [SessionNotice] = []
    public var promptWithdrawal: PromptWithdrawal? { pendingActionCoordinator.withdrawal }

    public func refreshPromptWithdrawal() async {
        await pendingActionCoordinator.refreshWithdrawal()
    }

    public var approvalPrompt: ApprovalPromptState? { pendingActionCoordinator.approvalPrompt }
    public var isRespondingToApproval: Bool { pendingActionCoordinator.isRespondingToApproval }
    public var approvalErrorMessage: String? { pendingActionCoordinator.approvalErrorMessage }
    /// The local bypass bit belongs to chats Talaria runs; an owner chat's owner decides its approvals (TAL-1043).
    public var isSessionApprovalBypassEnabled: Bool { ownerAttachment == nil && pendingActionCoordinator.isSessionApprovalBypassEnabled }
    public var clarificationPrompt: ClarificationPromptState? { pendingActionCoordinator.clarificationPrompt }
    public var clarificationDraftResponse: String { pendingActionCoordinator.clarificationDraftResponse }
    public var clarificationSelectedChoices: [String] { pendingActionCoordinator.clarificationSelectedChoices }

    public func selectClarificationStep(_ index: Int, promptID: String) {
        pendingActionCoordinator.selectClarificationStep(index, promptID: promptID)
    }

    public func toggleClarificationChoice(_ choice: String, promptID: String) {
        pendingActionCoordinator.toggleClarificationChoice(choice, promptID: promptID)
    }

    public func setClarificationDraftResponse(_ text: String, promptID: String) {
        pendingActionCoordinator.setClarificationDraftResponse(text, promptID: promptID)
    }

    public func submitClarificationDraft(promptID: String) async -> Bool {
        await pendingActionCoordinator.submitClarificationDraft(promptID: promptID)
    }

    /// True once the chat has a server session to load from and send to.
    public var hasSession: Bool { sessionID != nil }
    private var pendingNewChatSettings = ChatDraftSettings()

    /// User-owned draft choices; defaults continue to come from the creation response.
    public var newSessionSettings: ChatDraftSettings {
        var settings = pendingNewChatSettings
        settings.profileName = requestProfileName
        settings.workspacePath = currentWorkspace
        return settings
    }

    /// A new chat starts with no session so its screen, and the composer the user is already typing
    /// in, can appear before the server answers; this takes on the session the server created, in
    /// place, so nothing is rebuilt (TAL-636). Only the first adoption counts. The creation's `detail` brings what a
    /// list row lacks, such as a diagnostic chat's owner and frozen mode (TAL-1045).
    public func adoptCreatedSession(_ session: SessionSummary, detail: SessionDetail? = nil) {
        guard sessionID == nil, let id = Self.nonEmpty(session.sessionId) else { return }
        let previousAttachmentContext = attachmentContextID
        sessionID = id
        currentWorkspace = session.workspace
        serverWorkspacePath = session.workspace
        serverWorkspaceName = session.workspaceName
        serverPlaceLabel = session.placeLabel
        currentModel = session.model
        currentModelProvider = session.modelProvider
        currentModelOptionID = session.modelOptionID
        currentProfile = session.profile
        isCLISession = session.isCliSession == true
        isSessionReadOnly = session.isSessionReadOnly
        canBranch = session.canBranch == true
        displayTitle = Self.displayTitle(from: session.title)
        if let detail { applyReadOnlyState(from: detail) }
        attachmentCoordinator.adoptSessionContext(from: previousAttachmentContext)
        if let note = pendingVoiceDraft {
            pendingVoiceDraft = ChatDraftVoiceNote(id: note.id, file: note.file, filename: note.filename,
                context: attachmentContextID, timestamp: note.timestamp, transcript: note.transcript,
                uncertainStart: note.uncertainStart, uploadedAttachment: note.uploadedAttachment)
        }
    }

    public var isRespondingToClarification: Bool { pendingActionCoordinator.isRespondingToClarification }
    public var vaultPrompt: ClarificationPromptState? { pendingActionCoordinator.vaultPrompt }

    /// Answers the Agent's password-manager prompt with values keyed by field, or declines it with `nil` (TAL-887).
    @discardableResult
    public func respondToVaultPrompt(_ values: [String: String]?, promptID: String) async -> Bool {
        await pendingActionCoordinator.respondToVaultPrompt(values, promptID: promptID)
    }
    public var clarificationErrorMessage: String? { pendingActionCoordinator.clarificationErrorMessage }

    /// TAL-1321: the chat's connection operation as the server states it, with this user's own answers shown on top.
    public var connectionOperation: ConnectorOperationView? { pendingActionCoordinator.connectionOperation }
    public var connectionRunningTargets: Set<String> { pendingActionCoordinator.connectionRunningTargets }
    public var connectionErrorMessage: String? { pendingActionCoordinator.connectionErrorMessage }

    /// One answer to the operation `opID` names; `env` goes to the server and is kept nowhere.
    public func respondToConnectionOperation(_ move: ConnectorOperationMove, env: [String: String]? = nil, opID: String) async {
        await pendingActionCoordinator.respondToConnectionOperation(move, env: env, opID: opID)
    }

    /// TAL-1469: the chat's approval and question as the server holds them now, after one was answered elsewhere.
    public func refreshPendingPrompts() async {
        await pendingActionCoordinator.refreshPendingPrompts()
    }

    /// Back from an authorization link: the owner looks now, when the server offers that.
    public func wakeConnectionOperation() async {
        await pendingActionCoordinator.wakeConnectionOperation()
    }

    /// Closes a settled operation's result.
    public func dismissConnectionOperation(opID: String) {
        pendingActionCoordinator.dismissConnectionOperation(opID: opID)
    }
    public private(set) var currentGoal: SubmittedGoal?
    public private(set) var isSubmittingGoal = false
    private(set) var goalErrorMessage: String?
    public private(set) var hasActivatedGoalCommand = false

    /// Nil for a new chat until the server creates it; `adoptCreatedSession` sets it once (TAL-636).
    private var sessionID: String?
    private var currentWorkspace: String?
    /// The workspace the server last reported for this session, with its label (TAL-303).
    private var serverWorkspacePath: String?
    private var serverWorkspaceName: String?
    private var serverPlaceLabel: String?

    public var headerPlaceLabel: String? {
        if !hasSession { return selectedWorkspaceName ?? namedProfileTitle }
        if isUpdatingComposerConfiguration, currentWorkspace != serverWorkspacePath {
            return selectedWorkspaceName ?? serverPlaceLabel
        }
        return serverPlaceLabel
    }
    private var currentModel: String? {
        didSet { recomputeSelectedModelTitle() }
    }
    private var currentModelProvider: String? {
        didSet { recomputeSelectedModelTitle() }
    }
    /// TAL-301: the catalog entry the server says `currentModel` selects.
    private var currentModelOptionID: String? {
        didSet { recomputeSelectedModelTitle() }
    }
    private var currentProfile: String?
    private var isCLISession: Bool
    /// Server-owned view-only state (TAL-152). Seeded from the list row and
    /// refreshed from every applied `SessionDetail`, which is authoritative.
    public private(set) var isSessionReadOnly: Bool
    /// An owner chat stays `read_only` for Talaria's own writers (edit, regenerate, branch), but its owner takes new
    /// input while attached (TAL-1043).
    public var isComposerReadOnly: Bool { isSessionReadOnly && ownerAttachment?.isAttached != true }
    /// TAL-839: an external chat opens before the server has confirmed its identity and writability. Until a detail
    /// confirms them it is read-only and does not branch; this keeps the row's own values for a detail that omits them.
    private var accessPendingVerification: (readOnly: Bool, canBranch: Bool)?
    public var isVerifyingSessionAccess: Bool { accessPendingVerification != nil }
    /// TAL-1043: the Agent runtime that owns this chat, its capabilities and pending inputs; nil for a chat Talaria
    /// runs itself. Refreshed from every applied `SessionDetail`, admission and refusal; the offline cache keeps the last one.
    public private(set) var ownerAttachment: OwnerAttachment? {
        didSet { if ownerAttachment != oldValue { cacheOwnerAttachment() } }
    }
    /// TAL-1045: the mode the server froze when it created this chat; nil for a normal chat or an older server.
    /// Refreshed from every applied `SessionDetail`; the offline cache keeps the last one.
    public private(set) var executionMode: ExecutionMode? {
        didSet { if executionMode != oldValue { cacheExecutionMode() } }
    }
    /// The admission whose owner action awaits the server; its controls wait until it settles.
    public private(set) var ownerActionAdmissionID: String?

    fileprivate struct ReactionScope: Equatable, Sendable {
        let server: URL
        let sessionID: String
        let profile: String
        let activeProfile: String?
        let navigationGeneration: Int
        let ownerGeneration: Int?
    }

    public struct ReactionIntent: Equatable, Sendable {
        fileprivate let scope: ReactionScope
        fileprivate let view: MessageReactionView
        fileprivate let action: MessageReactionView.Action
    }

    private struct PendingReaction {
        let intent: ReactionIntent
        let id: UUID
        var readFloor: Int?
    }

    private var pendingReactions: [Int: PendingReaction] = [:]
    @ObservationIgnored private var earlierReactionRead = 0
    private var reactionOwnerProfile: String?
    private var reactionProfile: String {
        reactionOwnerProfile ?? currentProfile ?? requestProfileName ?? sessionListOwner?.activeProfileName ?? "default"
    }

    private var reactionScope: ReactionScope? {
        guard let sessionID, let ownerAttachment, ownerAttachment.isAttached, ownsCurrentCache,
              sessionListOwner?.isSwitchingActiveProfile != true else { return nil }
        return ReactionScope(server: server, sessionID: sessionID, profile: reactionProfile,
                             activeProfile: sessionListOwner?.activeProfileName, navigationGeneration: sendOwnershipGeneration,
                             ownerGeneration: ownerAttachment.executionGeneration)
    }

    public func reactionState(for view: MessageReactionView) -> MessageReactionView.State {
        guard !isViewingCachedData, let pending = pendingReactions[view.rowId], pending.intent.scope == reactionScope else {
            return view.state
        }
        return pending.intent.action.result
    }

    public func reactionIntent(for view: MessageReactionView, action: MessageReactionView.Action) -> ReactionIntent? {
        guard !isViewingCachedData, view.rowId > 0, let scope = reactionScope, view.actions.contains(action),
              pendingReactions[view.rowId]?.intent.scope != scope else { return nil }
        return ReactionIntent(scope: scope, view: view, action: action)
    }

    /// Only the display uses the preview. The transcript and its cache always hold confirmed server data.
    public func react(_ intent: ReactionIntent, modelContext: ModelContext? = nil) async -> Error? {
        let rowID = intent.view.rowId
        guard intent.scope == reactionScope, !isViewingCachedData, !Task.isCancelled,
              pendingReactions[rowID]?.intent.scope != intent.scope,
              messages.contains(where: { $0.reactionView == intent.view }) else { return nil }

        let writeID = UUID()
        pendingReactions[rowID] = PendingReaction(intent: intent, id: writeID)
        var writeError: Error?
        do {
            try await client.react(sessionID: intent.scope.sessionID, rowID: rowID, emoji: intent.action.emoji)
        } catch {
            writeError = error
        }
        guard pendingReactions[rowID]?.id == writeID else { return nil }
        guard intent.scope == reactionScope else {
            pendingReactions[rowID] = nil
            return nil
        }
        if let writeError, APIError.isDefinitiveWriteFailure(writeError) {
            pendingReactions[rowID] = nil
            return writeError
        }

        // A lost reply might have committed a toggle. Only a read begun after the write may retire its preview.
        pendingReactions[rowID]?.readFloor = sessionLoadRequestGeneration
        await loadSession(modelContext: modelContext, isRoutineReconciliation: true, reactionReadScope: intent.scope)
        guard intent.scope == reactionScope else { return nil }
        if pendingReactions[rowID]?.id == writeID {
            do {
                try await refreshEarlierReactions()
            } catch {
                return intent.scope == reactionScope ? (writeError ?? error) : nil
            }
        }
        guard intent.scope == reactionScope else { return nil }
        if pendingReactions[rowID]?.id == writeID { return writeError ?? lastError }
        if let writeError {
            let confirmed = messages.first { $0.reactionView?.rowId == rowID }?.reactionView
            if confirmed == nil || confirmed?.state.selected != intent.action.result.selected { return writeError }
        }
        return nil
    }

    private func settleReactionWrites(from session: SessionDetail?, readGeneration: Int) {
        guard !pendingReactions.isEmpty, let session, session.sessionId == sessionID, let loaded = session.messages else { return }
        let scope = reactionScope
        let visibleIDs = Set(loaded.compactMap { $0.reactionView?.rowId })
        for (rowID, pending) in pendingReactions {
            if pending.intent.scope != scope {
                pendingReactions[rowID] = nil
                continue
            }
            guard let floor = pending.readFloor, readGeneration > floor,
                  visibleIDs.contains(rowID) || !messages.contains(where: { $0.reactionView?.rowId == rowID }) else { continue }
            pendingReactions[rowID] = nil
        }
    }

    /// The ordinary reload only replaces the recent window. Read earlier loaded rows through Web's paging route and
    /// replace their reaction fields in place so an invalidation does not move the reader or reload another transcript.
    private func refreshEarlierReactions() async throws {
        guard let scope = reactionScope, !isViewingCachedData, let recentMessagesOffset,
              messages.prefix(max(0, recentMessagesOffset - messagesOffset)).contains(where: { $0.reactionView != nil }) else { return }
        let first = messagesOffset
        var before = recentMessagesOffset
        earlierReactionRead &+= 1
        let read = earlierReactionRead
        let readyWrites = pendingReactions.compactMapValues { $0.readFloor == nil ? nil : $0.id }
        var views: [Int: MessageReactionView] = [:]
        while before > first {
            let response = try await client.session(id: scope.sessionID, messageLimit: Self.messagePageLimit, messageBefore: before)
            guard !Task.isCancelled, scope == reactionScope, read == earlierReactionRead,
                  let session = response.session, session.sessionId == scope.sessionID,
                  session.profile.map({ $0 == scope.profile }) != false,
                  session.ownerAttachment?.isAttached == true,
                  session.ownerAttachment?.executionGeneration == scope.ownerGeneration,
                  let rows = session.messages, let offset = session.messagesOffset, offset < before else { return }
            for row in rows {
                if let view = row.reactionView { views[view.rowId] = view }
            }
            before = offset
        }
        var confirmed = messages
        var changed = false
        let earlierCount = max(0, (self.recentMessagesOffset ?? messagesOffset) - messagesOffset)
        for index in confirmed.indices.prefix(earlierCount) {
            guard let rowID = confirmed[index].reactionView?.rowId, let view = views[rowID] else { continue }
            if confirmed[index].reactionView != view {
                confirmed[index].reactionView = view
                changed = true
            }
            if let writeID = readyWrites[rowID], writeID == pendingReactions[rowID]?.id { pendingReactions[rowID] = nil }
        }
        if changed { messages = confirmed }
    }

    /// The owner's latest state and the frozen mode are the offline copy, whichever authoritative update brought them.
    private func cacheOwnerAttachment() {
        cacheDetailField { try CacheStore.cacheOwnerAttachment(self.ownerAttachment, serverURL: $0, sessionID: $1, in: $2) }
    }
    private func cacheExecutionMode() {
        cacheDetailField { try CacheStore.cacheExecutionMode(self.executionMode, serverURL: $0, sessionID: $1, in: $2) }
    }
    private func cacheDetailField(_ write: (URL, String, ModelContext) throws -> Void) {
        guard !isViewingCachedData, ownsCurrentCache, let sessionID, let context = runStatusCacheContext else { return }
        do {
            try write(server, sessionID, context)
        } catch {
            cacheErrorMessage = error.localizedDescription
        }
    }
    /// The server's branch gate (TAL-312), seeded and refreshed like `isSessionReadOnly`;
    /// a row without it (one cached before TAL-723) does not branch.
    public private(set) var canBranch: Bool
    /// The server's `assistant_name` (TAL-458), refreshed like `canBranch`; an older server that
    /// omits it gets the stock agent name.
    public private(set) var assistantName = "Hermes"
    private let server: URL
    /// The server's `ServerCacheGeneration` when this chat opened; the chat writes its cache only
    /// while it is unchanged.
    private let cacheGeneration: Int
    public let client: APIClient
    private let streamCoordinator: ChatStreamCoordinator
    private let pendingActionCoordinator: ChatPendingActionCoordinator
    private let attachmentCoordinator: ChatAttachmentCoordinator
    private let btwStreamClient: SSEStreamingClient
    private let liveActivityManager: any AgentLiveActivityManaging
    // A reply spoken by the on-device voice, as playable audio (TAL-1619). Injectable so tests
    // never run the real synthesizer.
    private let renderOnDeviceSpeech: @MainActor (String) async throws -> Data
    private let listenAudioSession: any ListenAudioSessionControlling
    /// Whether Listen activated the shared session since it last released it.
    private var listenHoldsAudioSession = false
    private let listenRemoteControlCenter: any ListenRemoteControlControlling
    private let userDefaults: UserDefaults
    private let pollingIntervals: ChatPollingIntervals
    // Real-time window over which rapid streaming updates coalesce into a single
    // scroll trigger / first content flush. Injectable so tests can drive
    // coalescing deterministically; production keeps the 16ms default.
    private let streamingScrollCoalescingDelayNanoseconds: UInt64
    // TAL-1410: each coalesced flush shows every buffered complete word at once and
    // holds a trailing partial word; this delay schedules the follow-up tick that
    // releases a held fragment. Display timing only — the buffer and final content
    // are untouched. Injectable for tests.
    private let streamingHeldFragmentRevealDelayNanoseconds: UInt64
    /// Whether the last paced tick held back a trailing fragment.
    @ObservationIgnored private var streamingRevealHeldFragment = false
    // Listen playback seam (#15): the factory builds an audio player from the server's
    // or the on-device voice's bytes; injectable so tests never construct a real
    // `AVAudioPlayer` (which requires decodable audio data).
    private let listenAudioPlayerFactory: @MainActor (Data) throws -> any ListenAudioPlaying
    private var listenAudioPlayer: (any ListenAudioPlaying)?
    // Identity of the Listen player currently playing. A stale finish callback from a
    // superseded player (e.g. switching messages mid-playback) must not clear the new
    // listen state or deactivate the session. See #252.
    private var activeListenPlayerID: ObjectIdentifier?
    // In-flight `POST /api/tts` fetch for the Listen action. Cancelled by
    // `stopListening()`; exposed (read-only) so tests can await the async
    // server-first path deterministically.
    @ObservationIgnored private(set) var listenPreparationTask: Task<Void, Never>?
    // Identity of the Listen request the in-flight fetch belongs to. A response
    // arriving after stop/switch carries a stale ID and is dropped instead of
    // starting audio the user no longer wants.
    private var activeListenRequestID: UUID?
    private var listenPlaybackTitle = String(localized: "Talaria response")
    /// Talk mode's reply playing through Listen's owner, told when it finishes on its own (TAL-1474).
    private var talkAudioFinish: (@MainActor () -> Void)?
    private var spokenRun: (streamID: String, turnID: String?, automatic: Bool)?
    /// Starts a new chat's session before Talk mode's first spoken turn, as the composer's send does.
    @ObservationIgnored public var talkWaitForSession: (@MainActor () async -> Bool)?
    @ObservationIgnored private var talkSessionStarting: Task<Bool, Never>?
    @ObservationIgnored public var talkRunStarted: (@MainActor () -> Void)?
    public private(set) var listenPlaybackPhase: ListenPlaybackPhase = .idle
    private(set) var listenPlaybackElapsedTime: TimeInterval = 0
    public private(set) var listenPlaybackDuration: TimeInterval = 0
    private(set) var listenPlaybackScrubTime: TimeInterval?
    public private(set) var listenPlaybackSpeed: ListenPlaybackSpeed
    @ObservationIgnored private var listenPlaybackTicker: Task<Void, Never>?
    /// Times the Now Playing refresh after a speed change. Injectable so tests advance it.
    @ObservationIgnored var listenClock: any Clock<Duration> = ContinuousClock()
    /// The pending Now Playing refresh after a speed change; readable so tests await it.
    @ObservationIgnored private(set) var listenNowPlayingRefreshTask: Task<Void, Never>?
    /// Dictation into this chat's composer. It lives as long as the chat rather than its composer, so a composer the
    /// navigation rebuilds keeps dictating (TAL-1477). Lazy: SwiftUI builds a view model on every `ChatView` init.
    @ObservationIgnored public private(set) lazy var voiceInput = ComposerVoiceInputController()
    /// Talk mode's own capture, so a spoken turn never touches the composer's dictation or draft (TAL-1474).
    @ObservationIgnored public private(set) lazy var talkVoiceInput = ComposerVoiceInputController()
    private var showsLiveActivityResponseExcerpts: Bool
    private var hasCompletedCurrentResponse: Bool { streamCoordinator.hasCompletedCurrentResponse }
    private var isStreamConnectionSuspended: Bool { streamCoordinator.isConnectionSuspended }
    public var isActiveStreamConnectionSuspended: Bool { streamCoordinator.isConnectionSuspended }
    /// One owned fetch per autocomplete catalog. Concurrent callers await the same
    /// task, so a cancelled composer `.task(id:)` neither cancels the request nor
    /// lets a later caller see an empty catalog as loaded. A finished handle is the
    /// cache; a failed load clears it so the next caller retries (TAL-160).
    @ObservationIgnored private var personalitySuggestionsLoad: Task<Void, Error>?
    @ObservationIgnored private var skillSlashSuggestionsLoad: Task<Void, Error>?
    private var queuedSlashMessages: [QueuedSlashMessage] = []
    /// What waits to send after the running response, in send order (TAL-630).
    public var queuedMessagePreviews: [QueuedMessagePreview] {
        queuedSlashMessages.map { QueuedMessagePreview(id: $0.id, text: $0.text, attachmentNames: $0.attachments.map(\.name), mayBeOnServer: $0.steerID != nil) }
    }
    /// The session's toolset override (TAL-631); nil until a session detail reports it.
    public private(set) var sessionToolsets: SessionToolsets?
    @ObservationIgnored private var toolsetsWriteTask: Task<(selection: SessionToolsets?, saved: Bool, uncertainty: Error?), Never>?
    @ObservationIgnored private var unconfirmedToolsetsWriteError: Error?
    private var toolsetsWriteGeneration = 0
    /// One queued message sends at a time, by the drain or by Send now.
    private var isSendingQueuedMessage = false
    private var activeBtwStreamID: String?
    private var activeBtwMessageID: String?
    private var activeBtwQuestion: String?
    private var activeBtwAnswer = ""
    /// TAL-372: the session's background work, as the server records it for every client.
    public private(set) var backgroundTasks: [BackgroundWorkTask] = []
    /// TAL-1337: on an owner chat, whether its owner's work could be read (`BackgroundTasksResponse.ownerWork`).
    public private(set) var backgroundOwnerWork: BackgroundTasksResponse.OwnerWork?
    /// Background reads started and the latest one shown: a slower, older read never replaces a newer one.
    private var backgroundReadsStarted = 0
    private var backgroundReadShown = 0
    /// What the card above the composer shows: the records the server pins.
    public var pinnedBackgroundTasks: [BackgroundWorkTask] { backgroundTasks.filter(\.pinned) }
    /// TAL-2340: each running process's latest output line by its process id, which the tool row that started it shows.
    public var processOutputTails: [String: String] {
        Dictionary(backgroundTasks.compactMap { task in task.processId.flatMap { id in task.outputTail.map { (id, $0) } } }, uniquingKeysWith: { _, last in last })
    }
    /// TAL-2333: the Background tasks sheet's records: the pinned ones, and the unit a delegation row's subagent opened
    /// when the server no longer pins it (finished work).
    public func backgroundSheetTasks(focusing taskID: String?) -> [BackgroundWorkTask] {
        backgroundTasks.filter { $0.pinned || $0.taskId == taskID }
    }
    /// TAL-1531: the server's count of `pinnedBackgroundTasks`, kept with the records it came with.
    private var backgroundPinnedCount: Int?
    /// What the Background tasks toolbar badge, chip and sheet entry show. The recount covers a server older than
    /// `pinned_count`; delete it once the minimum supported server sends the field.
    public var pinnedBackgroundTaskCount: Int { backgroundPinnedCount ?? pinnedBackgroundTasks.count }
    /// TAL-1580: the server's delegation summary with the chat and profile it was read for. Another chat or profile
    /// never shows it, and a server older than the summary leaves it nil.
    private var backgroundDelegationRead: (scope: BackgroundWorkScope, status: DelegationStatus)?
    private var backgroundDelegationStatus: DelegationStatus? {
        backgroundDelegationRead.flatMap { $0.scope == backgroundWorkScope ? $0.status : nil }
    }
    /// What Background Work shows above its rows, while the server says to show it.
    public var backgroundDelegationSummary: DelegationStatus? { backgroundDelegationStatus.flatMap { $0.visible ? $0 : nil } }
    /// The toolbar item and chip open Background Work while the server pins work or shows its summary, so a completion
    /// awaiting delivery stays reachable after its row finishes.
    public var showsBackgroundWorkEntry: Bool { pinnedBackgroundTaskCount > 0 || backgroundDelegationSummary != nil }
    /// Reads continue while any record is unsettled or the server's summary asks for them.
    private var backgroundWorkNeedsRefresh: Bool { backgroundTasks.contains(where: \.active) || backgroundDelegationStatus?.refresh == true }
    /// What the Queued messages toolbar badge and chip show: this device's unsent queue plus the owner's inputs as the
    /// server counts them. An owner chat queues nothing here, so neither side counts the other's rows. The recount
    /// covers a server older than `queued_input_count`; delete it once the minimum supported server sends the field.
    public var queuedMessageCount: Int {
        queuedMessagePreviews.count + (ownerAttachment.map { $0.queuedInputCount ?? $0.admissions.count } ?? 0)
    }
    @ObservationIgnored private var backgroundPollTask: Task<Void, Never>?
    private var isRefreshingCompletedResponseTitle = false
    private var latestServerLoadHadAssistantResponseAfterLatestUser = false
    private var needsComposerConfigurationReload = false
    private var pendingExplicitModelPick = false
    public private(set) var composerConfigurationInteractionGeneration = 0
    /// Last composer catalogs per server, so a chat's choices show before they load (TAL-437).
    private let responseCache: ResponseCache?

    @ObservationIgnored private weak var sessionListOwner: SessionListViewModel?
    private let resourceCacheVersionAtOpen: UUID?
    public var pendingResourceChange: PendingResourceChange? {
        guard ownsCurrentCache, let sessionID else { return nil }
        return sessionListOwner?.pendingChanges["session:\(sessionID)"]
    }

    public func reconcileResourceTitle() {
        guard ownsCurrentCache, let sessionID, let title = sessionListOwner?.confirmedTitle(for: sessionID) else { return }
        displayTitle = Self.displayTitle(from: title)
    }

    private var pendingModelSelection: (option: ModelCatalogOption, sessionID: String, ownership: Int)?
    private var modelSelectionNeedsReconciliation = false
    private var confirmedModelTitle = String(localized: "Model")
    /// A profile name seeded from the last response (TAL-437) only shows; requests wait for the
    /// live load or the user's pick, since another device may have switched profiles since.
    private var isProfileSelectionFromCache = false
    private var didShowCachedComposerChoices = false
    public private(set) var pendingVoiceDraft: ChatDraftVoiceNote?
    private var mediaGeneration = 0
    @ObservationIgnored private var isTranscriptScrolling = false
    @ObservationIgnored private var deferredTranscriptCache: (sessionID: String, context: ModelContext)?
    /// TAL-1761: seconds until the server wants this detail read again (a running delegated child has no stream of its
    /// own); nil when it does not.
    public private(set) var serverRefreshAfter: Int?

    public init(
        session: SessionSummary,
        server: URL,
        client: APIClient? = nil,
        streamClient: SSEStreamingClient? = nil,
        approvalStreamClient: SSEStreamingClient? = nil,
        clarifyStreamClient: SSEStreamingClient? = nil,
        btwStreamClient: SSEStreamingClient? = nil,
        liveActivityManager: (any AgentLiveActivityManaging)? = nil,
        showsLiveActivityResponseExcerpts: Bool = false,
        pollingIntervals: ChatPollingIntervals = .standard,
        streamingScrollCoalescingDelayNanoseconds: UInt64 = 16_000_000,
        streamingHeldFragmentRevealDelayNanoseconds: UInt64 = 48_000_000,
        renderOnDeviceSpeech: (@MainActor (String) async throws -> Data)? = nil,
        listenAudioSession: (any ListenAudioSessionControlling)? = nil,
        listenRemoteControlCenter: (any ListenRemoteControlControlling)? = nil,
        listenAudioPlayerFactory: (@MainActor (Data) throws -> any ListenAudioPlaying)? = nil,
        draftAttachmentStore: any ChatDraftAttachmentStoring = ChatDraftAttachmentStore.shared,
        userDefaults: UserDefaults = .standard,
        responseCache: ResponseCache? = nil,
        networkPath: (any NetworkPathObserving)? = nil,
        sessionListOwner: SessionListViewModel? = nil
    ) {
        self.sessionListOwner = sessionListOwner
        resourceCacheVersionAtOpen = session.sessionId.flatMap { sessionListOwner?.resourceCacheVersion(for: $0) }
        self.responseCache = responseCache
        sessionID = session.sessionId
        if let key = Self.companionMemoryKey(server: server, sessionID: session.sessionId), var remembered = Self.companionMemory[key] {
            remembered.forgetLiveCalls()
            companionFocus = remembered
        } else {
            companionFocus = ChatCompanionFocus(isHidden: !ChatTranscriptDisplaySettings.opensCompanionPage(in: userDefaults))
        }
        currentWorkspace = session.workspace
        serverWorkspacePath = session.workspace
        serverWorkspaceName = session.workspaceName
        serverPlaceLabel = session.placeLabel
        currentModel = session.model
        currentModelProvider = session.modelProvider
        currentModelOptionID = session.modelOptionID
        currentProfile = session.profile
        isCLISession = session.isCliSession == true
        if session.accessProvisional == true {
            accessPendingVerification = (session.isSessionReadOnly, session.canBranch == true)
            isSessionReadOnly = true
            canBranch = false
        } else {
            isSessionReadOnly = session.isSessionReadOnly
            canBranch = session.canBranch == true
        }
        selectedRowIsStreaming = session.isStreaming
        selectedRowActiveStreamID = Self.nonEmpty(session.activeStreamId)
        self.server = server
        cacheGeneration = ServerCacheGeneration.current(for: server)
        let resolvedClient = client ?? APIClient(baseURL: server)
        let resolvedStreamClient = streamClient ?? SSEClient()
        let resolvedLiveActivityManager = liveActivityManager ?? PlatformHooks.liveActivityManager()
        self.client = resolvedClient
        self.streamCoordinator = ChatStreamCoordinator(
            client: resolvedClient,
            streamClient: resolvedStreamClient,
            liveActivityManager: resolvedLiveActivityManager,
            showsLiveActivityResponseExcerpts: showsLiveActivityResponseExcerpts,
            networkPath: networkPath
        )
        self.pendingActionCoordinator = ChatPendingActionCoordinator(
            client: resolvedClient,
            approvalStreamClient: approvalStreamClient ?? SSEClient(),
            clarifyStreamClient: clarifyStreamClient ?? SSEClient(),
            pollingIntervals: pollingIntervals
        )
        self.attachmentCoordinator = ChatAttachmentCoordinator(
            client: resolvedClient,
            draftAttachmentStore: draftAttachmentStore
        )
        self.btwStreamClient = btwStreamClient ?? SSEClient()
        self.liveActivityManager = resolvedLiveActivityManager
        self.showsLiveActivityResponseExcerpts = showsLiveActivityResponseExcerpts
        self.pollingIntervals = pollingIntervals
        self.streamingScrollCoalescingDelayNanoseconds = streamingScrollCoalescingDelayNanoseconds
        self.streamingHeldFragmentRevealDelayNanoseconds = streamingHeldFragmentRevealDelayNanoseconds
        self.renderOnDeviceSpeech = renderOnDeviceSpeech ?? { try await OnDeviceSpeech.render($0) }
        self.listenAudioSession = listenAudioSession ?? ListenAudioSessionController()
        self.listenRemoteControlCenter = listenRemoteControlCenter ?? ListenRemoteControlController()
        self.userDefaults = userDefaults
        self.listenPlaybackSpeed = ListenPlaybackSpeed.stored(in: userDefaults)
        self.listenAudioPlayerFactory = listenAudioPlayerFactory
            ?? { try ListenAudioPlayer(data: $0) }
        displayTitle = Self.displayTitle(from: session.title)
        self.streamCoordinator.attach(delegate: self)
        self.pendingActionCoordinator.delegate = self
        self.pendingActionCoordinator.approvalHeadDidBecomeVisible = { prompt in
            PendingActionNotificationService.shared.observe(prompt, server: server)
        }
        self.pendingActionCoordinator.clarificationHeadDidBecomeVisible = { prompt in
            PendingActionNotificationService.shared.observe(prompt, server: server)
        }
        self.attachmentCoordinator.delegate = self
        recomputeSelectedModelTitle()
        #if DEBUG
        UITestCacheOwnerHook.created(self)
        #endif
    }

    /// Fills the composer's empty catalogs from the last responses (TAL-437). Called when the chat
    /// appears rather than in `init`, because SwiftUI builds a view model on every `ChatView` init
    /// and this reads files. Runs once; the live load replaces what it shows.
    public func showCachedComposerChoices() {
        guard let responseCache, !didShowCachedComposerChoices else { return }
        didShowCachedComposerChoices = true
        let initialProfileName = selectedProfileName
        applyComposerConfigurationState(
            ChatComposerConfigLoader.cachedState(from: composerConfigurationState, cache: responseCache),
            confirmsReasoning: false
        )
        if selectedProfileName != initialProfileName {
            isProfileSelectionFromCache = true
        }
    }

    deinit {
        for command in serverCommands.values { command.cancel() }
        backgroundPollTask?.cancel()
        pendingStreamingScrollTriggerTask?.cancel()
        pendingStreamingContentFlushTask?.cancel()
        listenPreparationTask?.cancel()
        listenPlaybackTicker?.cancel()
        initialTranscriptPrefetch?.task.cancel()
    }
}

// Everything below is in an extension, not the class body: `@Observable` expands over each member of the class
// body in every compile job that looks up a ChatViewModel member, about 2 s per job at this size (TAL-2470).
// Stored properties stay in the class body above.
extension ChatViewModel {

    public func setShowsLiveActivityResponseExcerpts(_ shows: Bool) {
        guard showsLiveActivityResponseExcerpts != shows else { return }

        showsLiveActivityResponseExcerpts = shows
        streamCoordinator.setShowsLiveActivityResponseExcerpts(shows)
    }

    public var showsListenPlaybackBar: Bool {
        // Talk mode speaks through Listen's owner but shows its own surface (TAL-1474).
        listenPlaybackPhase != .idle && talkAudioFinish == nil
    }

    public var listenPlaybackDisplayTime: TimeInterval {
        listenPlaybackScrubTime ?? listenPlaybackElapsedTime
    }

    nonisolated static func resetActiveStreamSnapshotsForTesting() {
        ActiveChatStreamSnapshotStore.shared.removeAll()
    }

    // Test seam: deterministically await the in-flight coalesced scroll-trigger task
    // so streaming assertions never depend on the real coalescing window elapsing.
    // No-op when no trigger is pending.
    func awaitPendingStreamingScrollTriggerForTesting() async {
        await pendingStreamingScrollTriggerTask?.value
    }

    private struct ActiveStreamMessageMerge {
        let messages: [ChatMessage]
        let streamingAssistantMessageID: String?
        let usedSnapshotMessagesOffset: Bool
    }

    private var requestedModelOption: ModelCatalogOption? {
        guard let pendingModelSelection, pendingModelSelection.sessionID == sessionID,
              pendingModelSelection.ownership == sendOwnershipGeneration else { return nil }
        return pendingModelSelection.option
    }

    public var selectedModelID: String? {
        requestedModelOption.map { $0.bareID ?? $0.id } ?? currentModel
    }

    public var selectedModelProviderID: String? {
        if let option = requestedModelOption { return option.providerID }
        return currentModelProvider
    }

    public var selectedModelOptionID: String? {
        requestedModelOption?.id ?? currentModelOptionID
    }

    /// The catalog entry a draft picked. A draft saved before drafts kept the
    /// entry id (TAL-301) holds only the server's bare pair, which the stamped
    /// entry carries as `bareID`/`providerID`.
    private func draftModelOption(_ settings: ChatDraftSettings, modelID: String) -> ModelCatalogOption? {
        let options = modelCatalogGroups.flatMap(\.models)
        guard settings.modelOptionID == nil else {
            return options.firstSelected(optionID: settings.modelOptionID, modelID: modelID, providerID: settings.modelProviderID)
        }
        return options.first { $0.bareID == modelID && $0.providerID == settings.modelProviderID }
            ?? options.firstSelected(optionID: nil, modelID: modelID, providerID: settings.modelProviderID)
    }

    public var selectedWorkspacePath: String? {
        currentWorkspace
    }

    /// The server's label for the selected workspace: the session's own, else the picked root's (TAL-303).
    public var selectedWorkspaceName: String? {
        guard let currentWorkspace else { return nil }
        if currentWorkspace == serverWorkspacePath {
            return serverWorkspaceName
        }
        return workspaceRoots.first(where: { $0.path == currentWorkspace })?.name
    }

    /// Adopts the workspace a server session payload reports, with its label (TAL-303).
    private func applyServerWorkspace(_ path: String?, name: String?, placeLabel: String?) {
        serverPlaceLabel = placeLabel
        guard let path else { return }
        currentWorkspace = path
        serverWorkspacePath = path
        serverWorkspaceName = name
    }

    public var selectedProfileTitle: String {
        namedProfileTitle ?? String(localized: "Profile")
    }

    private var namedProfileTitle: String? {
        let profileName = selectedProfileName ?? currentProfile
        guard let profileName, !profileName.isEmpty else {
            return nil
        }

        if let option = profileOptions.first(where: { $0.name == profileName }) {
            return option.displayName
        }

        return profileName == "default" ? String(localized: "Default") : profileName
    }

    public var selectedModelTitle: String { requestedModelOption?.displayName ?? confirmedModelTitle }

    private func recomputeSelectedModelTitle() {
        let title: String
        if let currentModel, !currentModel.isEmpty {
            let catalogName = modelCatalogGroups
                .flatMap(\.models)
                .firstSelected(optionID: currentModelOptionID, modelID: currentModel, providerID: currentModelProvider)?
                .displayName
            title = catalogName ?? Self.compactModelTitle(currentModel)
        } else {
            title = String(localized: "Model")
        }
        if confirmedModelTitle != title { confirmedModelTitle = title }
    }

    public func isSelectedProfile(_ profile: ProfileSummary) -> Bool {
        guard let profileName = profile.normalizedName else { return false }
        return profileName == (Self.nonEmpty(selectedProfileName) ?? Self.nonEmpty(currentProfile))
    }

    private func scheduleStreamingScrollTrigger() {
        guard pendingStreamingScrollTriggerTask == nil else { return }

        let expectedSessionID = sessionID
        let delay = streamingScrollCoalescingDelayNanoseconds
        pendingStreamingScrollTriggerTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: delay)
            guard let self else { return }

            self.pendingStreamingScrollTriggerTask = nil
            guard !Task.isCancelled, self.sessionID == expectedSessionID else { return }

            self.streamingScrollTrigger += 1
        }
    }

    private func cancelPendingStreamingScrollTrigger() {
        pendingStreamingScrollTriggerTask?.cancel()
        pendingStreamingScrollTriggerTask = nil
    }

    private func scheduleStreamingContentFlush(afterNanoseconds delay: UInt64? = nil) {
        guard pendingStreamingContentFlushTask == nil else { return }

        let expectedSessionID = sessionID
        let resolvedDelay = delay ?? streamingScrollCoalescingDelayNanoseconds
        pendingStreamingContentFlushTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: resolvedDelay)
            // A cancelled tick no longer owns the slot; a newer tick may already hold it (TAL-1410).
            guard let self, !Task.isCancelled else { return }

            self.pendingStreamingContentFlushTask = nil
            guard self.sessionID == expectedSessionID else { return }

            self.drainStreamingContentTick()
        }
    }

#if DEBUG
    /// Drives the real paced reveal without a wall-clock race in hosted rendering tests.
    func revealStreamingContentTickForTesting() {
        cancelPendingStreamingContentFlush()
        drainStreamingContentTick()
    }

    var pendingStreamingContentFlushTaskForTesting: Task<Void, Never>? { pendingStreamingContentFlushTask }

    /// True while a queued message's send holds the queue, so a test sees whether a drain started.
    var isSendingQueuedMessageForTesting: Bool { isSendingQueuedMessage }

    /// Nil once the background card's polling has stopped, so a test sees that nothing polls again.
    var backgroundPollTaskForTesting: Task<Void, Never>? { backgroundPollTask }

    var isPollingConnectionOperationForTesting: Bool { pendingActionCoordinator.connectionPollingTaskForTesting != nil }

    var initialTranscriptPrefetchForTesting: Task<SessionResponse, Error>? { initialTranscriptPrefetch?.task }
#endif

    /// One coalesced flush tick: shows all buffered complete words (reasoning
    /// still flushes whole) and reschedules itself only while a trailing
    /// fragment is held. Completion paths (done/cancel/error/interim/snapshot)
    /// show everything via `flushPendingStreamingContent()`, which cancels any
    /// scheduled tick.
    private func drainStreamingContentTick() {
        var didMutate = false
        if flushAssistantTokens(holdingTrailingFragment: true) {
            didMutate = true
        }
        if flushReasoningChunks() {
            didMutate = true
        }

        if didMutate {
            scheduleStreamingScrollTrigger()
        }

        if !pendingAssistantTokenText.isEmpty {
            scheduleStreamingContentFlush(afterNanoseconds: streamingHeldFragmentRevealDelayNanoseconds)
        }
    }

    private func cancelPendingStreamingContentFlush() {
        pendingStreamingContentFlushTask?.cancel()
        pendingStreamingContentFlushTask = nil
    }

    private func resetPendingStreamingContentBuffers() {
        cancelPendingStreamingContentFlush()
        pendingAssistantTokenText = ""
        streamingRevealHeldFragment = false
        pendingReasoningText = ""
        pendingReasoningTitles = []
    }

    func flushPendingStreamingContent() {
        cancelPendingStreamingContentFlush()

        var didMutate = false
        if flushAssistantTokens() {
            didMutate = true
        }
        if flushReasoningChunks() {
            didMutate = true
        }

        if didMutate {
            scheduleStreamingScrollTrigger()
        }
    }

    private var requestProfileName: String? {
        (isProfileSelectionFromCache ? nil : Self.nonEmpty(selectedProfileName)) ?? Self.nonEmpty(currentProfile)
    }

    private var requestModelProvider: String? {
        Self.nonEmpty(currentModelProvider)
    }

    private func explicitModelPickForChatStart() -> Bool {
        pendingExplicitModelPick && Self.nonEmpty(currentModel) != nil
    }

    private func completeExplicitModelPickForChatStart(_ explicitModelPick: Bool) {
        if explicitModelPick {
            pendingExplicitModelPick = false
        }
    }

    public func loadComposerConfiguration() async {
        guard !isUpdatingComposerConfiguration else { return }
        if isLoadingComposerConfiguration {
            needsComposerConfigurationReload = true
            return
        }

        isLoadingComposerConfiguration = true
        composerConfigurationErrorMessage = nil
        lastError = nil
        defer { isLoadingComposerConfiguration = false }

        repeat {
            needsComposerConfigurationReload = false

            let initialState = composerConfigurationState
            let ownership = sendOwnershipGeneration
            let targetSessionID = sessionID
            let reasoningReadFloor = reasoningGatingFetchToken
            let result = await ChatComposerConfigLoader(client: client, cache: responseCache, sessionID: sessionID,
                                                        loadsReasoning: ownerAttachment == nil)
                .loadConfiguration(from: initialState)

            guard !isUpdatingComposerConfiguration, !Task.isCancelled,
                  ownership == sendOwnershipGeneration, targetSessionID == sessionID else { return }
            guard composerConfigurationState == initialState, reasoningReadFloor == reasoningGatingFetchToken else {
                needsComposerConfigurationReload = true
                continue
            }

            applyComposerConfigurationState(result.state,
                confirmsReasoning: result.reasoningLoaded && result.state.selectedReasoningEffort != nil)
            if !hasSession, let effort = pendingNewChatSettings.reasoningEffort { selectedReasoningEffort = effort }
            if result.configurationError == nil {
                isProfileSelectionFromCache = false
            }

            guard let error = result.configurationError, !APIError.isCancellation(error) else { continue }
            if case APIError.network = error { continue }
            lastError = error
            composerConfigurationErrorMessage = error.localizedDescription
        } while needsComposerConfigurationReload
    }

    /// Refreshes the model catalog when a picker opens: refetch `/api/models`
    /// (so the sheet stops pinning the chat-load-time snapshot), then overlay
    /// the active provider's live list from `/api/models/live`. Failures are
    /// silent by design — the picker keeps whatever it already shows.
    public func refreshModelCatalogForPickerOpen() async {
        if modelSelectionNeedsReconciliation { _ = await reconcileRequestedModel() }
        if pendingReasoningSelection?.needsReadback == true { _ = await reconcileRequestedReasoningEffort() }
        if !isUpdatingComposerConfiguration, let pending = pendingOwnerReasoningSelection,
           pending.readFloor != nil, requestedOwnerReasoningEffort != nil {
            await readOwnerConfigurationSession(id: pending.sessionID, ownership: pending.ownership)
        }
        if let response = try? await client.models() {
            let groups = response.catalogGroups
            if !groups.isEmpty {
                modelCatalogGroups = groups
            }
        }

        if let live = try? await client.modelsLive() {
            modelCatalogGroups = modelCatalogGroups.mergingLiveModels(from: live)
        }
    }

    private var composerConfigurationState: ChatComposerConfigState {
        ChatComposerConfigState(
            currentWorkspace: currentWorkspace,
            currentModel: currentModel,
            currentModelProvider: currentModelProvider,
            currentModelOptionID: currentModelOptionID,
            currentProfile: currentProfile,
            selectedProfileName: selectedProfileName,
            selectedReasoningEffort: selectedReasoningEffort,
            supportedReasoningEfforts: supportedReasoningEfforts,
            supportsReasoningEffort: supportsReasoningEffort,
            modelCatalogGroups: modelCatalogGroups,
            agentCommands: agentCommands,
            workspaceRoots: workspaceRoots,
            workspaceSuggestions: workspaceSuggestions,
            profileOptions: profileOptions,
            isSingleProfileMode: isSingleProfileMode
        )
    }

    private func applyComposerConfigurationState(_ state: ChatComposerConfigState, confirmsReasoning: Bool) {
        currentWorkspace = state.currentWorkspace
        currentModel = state.currentModel
        currentModelProvider = state.currentModelProvider
        currentModelOptionID = state.currentModelOptionID
        currentProfile = state.currentProfile
        selectedProfileName = state.selectedProfileName
        if ownerAttachment == nil {
            if pendingReasoningSelection == nil || confirmsReasoning { selectedReasoningEffort = state.selectedReasoningEffort }
            supportedReasoningEfforts = state.supportedReasoningEfforts
            supportsReasoningEffort = state.supportsReasoningEffort
        }
        modelCatalogGroups = state.modelCatalogGroups
        agentCommands = state.agentCommands
        workspaceRoots = state.workspaceRoots
        workspaceSuggestions = state.workspaceSuggestions
        profileOptions = state.profileOptions
        isSingleProfileMode = state.isSingleProfileMode
    }

    public func refreshApprovalBypassState() async {
        await pendingActionCoordinator.refreshApprovalBypassState()
    }

    /// A chat open's composer controls (TAL-839): the configuration, then `afterConfiguration` (restored draft
    /// settings, which need it), alongside the approval bypass state, which needs neither.
    public func loadComposerStartup(afterConfiguration: () async -> Void = {}) async {
        async let approvalBypassState: Void = refreshApprovalBypassState()
        await loadComposerConfiguration()
        await afterConfiguration()
        await approvalBypassState
    }

    private var isModelOrWorkspaceSelectionBlockedByStream: Bool {
        activeStreamID != nil && ownerAttachment?.isAttached != true
    }

    @discardableResult
    public func selectComposerModel(
        _ option: ModelCatalogOption,
        reasoningEffort: String? = nil,
        recordsInteraction: Bool = true
    ) async -> Bool {
        if recordsInteraction {
            composerConfigurationInteractionGeneration &+= 1
        }
        guard !isViewingCachedData else {
            composerConfigurationErrorMessage = String(localized: "Reconnect to the server to change models.")
            return false
        }

        guard !isModelOrWorkspaceSelectionBlockedByStream else {
            composerConfigurationErrorMessage = String(localized: "Wait for the current response to finish before changing models.")
            return false
        }

        guard !isUpdatingComposerConfiguration else { return false }
        if let reasoningEffort {
            guard ownerAttachment?.reasoningControl?.canSet(reasoningEffort) == true else { return false }
        }
        if modelSelectionNeedsReconciliation {
            guard await reconcileRequestedModel() != nil else { return false }
        }
        guard reasoningEffort != nil || !option.isSelected(optionID: currentModelOptionID, modelID: currentModel, providerID: currentModelProvider) else {
            return false
        }

        guard let sessionID else {
            currentModel = option.bareID ?? option.id
            currentModelProvider = option.providerID
            currentModelOptionID = option.id
            pendingExplicitModelPick = true
            pendingNewChatSettings.modelID = option.id
            pendingNewChatSettings.modelProviderID = option.providerID
            pendingNewChatSettings.modelOptionID = option.id
            composerConfigurationErrorMessage = nil
            await loadComposerConfiguration()
            return true
        }

        pendingModelSelection = (option, sessionID, sendOwnershipGeneration)
        defer { if !modelSelectionNeedsReconciliation { pendingModelSelection = nil } }
        return await switchSessionModel(id: sessionID, workspace: currentWorkspace, model: option.id, provider: option.providerID,
                                        reasoningEffort: reasoningEffort)
    }

    public func cancelModelSwitch() {
        modelSwitchConfirmation = nil
    }

    @discardableResult
    public func confirmModelSwitch(_ confirmation: ModelSwitchConfirmation) async -> Bool {
        guard modelSwitchConfirmation == confirmation, sessionID == confirmation.sessionID else { return false }
        modelSwitchConfirmation = nil
        return await switchSessionModel(id: confirmation.sessionID, workspace: confirmation.workspace,
                                        model: confirmation.model, provider: confirmation.provider, confirmToken: confirmation.confirmToken,
                                        reasoningEffort: confirmation.reasoningEffort)
    }

    /// Confirmed state stays server-owned; the picker alone overlays its own write while it is in flight.
    private func switchSessionModel(id: String, workspace: String?, model: String, provider: String?, confirmToken: String? = nil,
                                    reasoningEffort: String? = nil) async -> Bool {
        if ownerAttachment != nil {
            var payload: [String: JSONValue] = ["model": .string(model), "provider": provider.map(JSONValue.string) ?? .null]
            if let confirmToken { payload["confirm"] = .string(confirmToken) }
            if let reasoningEffort { payload["reasoning"] = .string(reasoningEffort) }
            return await mutateOwnerConfiguration(operation: "model", payload: payload)
        }
        guard reasoningEffort == nil, !isUpdatingComposerConfiguration,
              canRunConfigurationSlashCommand(String(localized: "change models")) else { return false }
        let ownership = sendOwnershipGeneration
        isUpdatingComposerConfiguration = true
        modelSwitchConfirmation = nil
        composerConfigurationErrorMessage = nil
        sendErrorMessage = nil
        lastError = nil
        defer { isUpdatingComposerConfiguration = false }

        do {
            let response = try await client.updateSession(id: id, workspace: workspace, model: model, modelProvider: provider, confirmToken: confirmToken)
            guard ownership == sendOwnershipGeneration, sessionID == id, !Task.isCancelled else { return false }
            guard let session = response.session, session.sessionId == id, let appliedModel = Self.nonEmpty(session.model) else {
                throw APIError.decoding(underlying: DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Model update omitted its authoritative session")))
            }
            applySwitchedModel(session, model: appliedModel, submittedModel: model, provider: provider)
            applyServerWorkspace(session.workspace, name: session.workspaceName, placeLabel: session.placeLabel)
            pendingExplicitModelPick = true
            await refreshReasoningEffortGating()
            return true
        } catch {
            guard ownership == sendOwnershipGeneration, sessionID == id, !Task.isCancelled else { return false }
            if requestedModelOption != nil && !APIError.isDefinitiveWriteFailure(error) {
                modelSelectionNeedsReconciliation = true
                if let applied = await reconcileRequestedModel() {
                    if !applied { lastError = error; composerConfigurationErrorMessage = error.localizedDescription }
                    return applied
                }
            }
            if let refusal = (error as? APIError)?.modelConfirmationRequired {
                modelSwitchConfirmation = ModelSwitchConfirmation(warnings: refusal.warnings, sessionID: id, workspace: workspace,
                                                                  model: model, provider: provider, confirmToken: refusal.confirmToken)
            } else {
                lastError = error
                composerConfigurationErrorMessage = error.localizedDescription
            }
            return false
        }
    }

    private func applySwitchedModel(_ session: SessionDetail, model: String, submittedModel: String, provider: String?) {
        currentModelOptionID = session.modelOptionID
        currentModel = model
        // Older servers omit the provider; retain it only for the exact submitted model.
        currentModelProvider = session.modelProvider ?? (session.modelOptionID == nil && model == submittedModel ? provider : nil)
        applyPromptCache(from: ContextWindowSnapshot(session: session))
    }

    /// A lost acknowledgement is read back, never replayed. Reopening retries only the read if it also failed.
    private func reconcileRequestedModel() async -> Bool? {
        guard let pending = pendingModelSelection, let option = requestedModelOption else {
            modelSelectionNeedsReconciliation = false
            pendingModelSelection = nil
            return nil
        }
        guard let response = try? await client.session(id: pending.sessionID, includeMessages: false),
              let session = response.session, session.sessionId == pending.sessionID, let model = Self.nonEmpty(session.model),
              pending.ownership == sendOwnershipGeneration, sessionID == pending.sessionID,
              pendingModelSelection?.option == option, !Task.isCancelled else { return nil }
        applySwitchedModel(session, model: model, submittedModel: option.id, provider: option.providerID)
        let applied = session.modelOptionID == option.id
            || model == (option.bareID ?? option.id) && currentModelProvider == option.providerID
        modelSelectionNeedsReconciliation = false
        pendingModelSelection = nil
        if applied { pendingExplicitModelPick = true }
        await refreshReasoningEffortGating()
        return applied
    }

    /// Re-queries `GET /api/reasoning` for the current model/provider and updates
    /// the effort gating (issue #18). Failures are silent to the user, but reset
    /// the gating to the "unknown" fallback (static effort list, control shown) —
    /// keeping the previous model's gating after a successful model switch could
    /// hide the control for a model that supports it, or offer efforts the new
    /// model rejects. If the selected effort is no longer supported, snaps to the
    /// server's coerced `reasoning_effort`.
    func refreshReasoningEffortGating() async {
        guard !isViewingCachedData, ownerAttachment == nil else { return }

        reasoningGatingFetchToken += 1
        let token = reasoningGatingFetchToken

        guard let response = try? await client.reasoning(
            model: Self.nonEmpty(currentModel),
            provider: Self.nonEmpty(currentModelProvider), sessionID: sessionID
        ) else {
            if token == reasoningGatingFetchToken {
                supportedReasoningEfforts = nil
                supportsReasoningEffort = nil
            }
            return
        }

        guard token == reasoningGatingFetchToken, ownerAttachment == nil else { return }

        supportedReasoningEfforts = response.effortOptions
        supportsReasoningEffort = response.supportsReasoningEffort

        if let pending = pendingReasoningSelection, pending.needsReadback, requestedReasoningEffort != nil,
           let serverEffort = response.effectiveEffort {
            selectedReasoningEffort = serverEffort
            if serverEffort == pending.effort { composerConfigurationErrorMessage = nil }
        } else if let selected = Self.nonEmpty(selectedReasoningEffort)?.lowercased(),
           let supported = supportedReasoningEfforts,
           !supported.contains(selected),
           let serverEffort = Self.nonEmpty(response.effectiveEffort) {
            selectedReasoningEffort = serverEffort
        }
    }

    /// Refetches the workspace registry after the manager sheet mutated it
    /// (issue #22), so the picker reflects adds/removes/renames/reorders.
    public func refreshWorkspaceRoots() async {
        guard !isViewingCachedData else { return }

        do {
            let response = try await client.workspaces()
            workspaceRoots = response.workspaces ?? []
            workspaceSuggestions = workspaceRoots.compactMap(\.path)
        } catch {
            lastError = error
        }
    }

    public func loadWorkspaceSuggestions(prefix: String) async {
        guard !isViewingCachedData else {
            workspaceSuggestions = workspaceRoots.compactMap(\.path)
            return
        }

        do {
            let response = try await client.workspaceSuggestions(prefix: prefix)
            guard !Task.isCancelled else { return }
            workspaceSuggestions = response.suggestions ?? []
        } catch {
            guard !Task.isCancelled, !APIError.isCancellation(error) else { return }
            lastError = error
            composerConfigurationErrorMessage = error.localizedDescription
        }
    }

    public func loadPersonalitySuggestions() async {
        let load = personalitySuggestionsLoad ?? Task {
            do {
                personalitySuggestions = (try await client.personalities()).autocompleteNames ?? []
            } catch {
                personalitySuggestionsLoad = nil
                lastError = error
                composerConfigurationErrorMessage = error.localizedDescription
                throw error
            }
        }
        personalitySuggestionsLoad = load
        _ = try? await load.value
    }

    public func loadSkillSlashSuggestions() async {
        _ = try? await skillSlashSuggestionsLoadTask().value
    }

    private func skillSlashSuggestionsLoadTask() -> Task<Void, Error> {
        let load = skillSlashSuggestionsLoad ?? Task {
            do {
                let response = try await client.skills()
                skillSlashSuggestions = SlashSkillFormatter.suggestions(from: response.skills ?? [])
            } catch {
                skillSlashSuggestionsLoad = nil
                lastError = error
                throw error
            }
        }
        skillSlashSuggestionsLoad = load
        return load
    }

    @discardableResult
    public func selectWorkspacePath(
        _ path: String,
        recordsInteraction: Bool = true
    ) async -> Bool {
        if recordsInteraction {
            composerConfigurationInteractionGeneration &+= 1
        }
        let workspace = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !workspace.isEmpty else { return false }

        guard workspace != currentWorkspace else {
            return false
        }

        guard !isViewingCachedData else {
            composerConfigurationErrorMessage = String(localized: "Reconnect to the server to change workspace.")
            return false
        }

        guard !isModelOrWorkspaceSelectionBlockedByStream else {
            composerConfigurationErrorMessage = String(localized: "Wait for the current response to finish before changing workspace.")
            return false
        }

        guard let sessionID else {
            currentWorkspace = workspace
            pendingNewChatSettings.workspacePath = workspace
            composerConfigurationErrorMessage = nil
            return true
        }

        if ownerAttachment != nil {
            return await mutateOwnerConfiguration(operation: "workspace", payload: ["cwd": .string(workspace)])
        }

        let previousWorkspace = currentWorkspace
        currentWorkspace = workspace
        isUpdatingComposerConfiguration = true
        composerConfigurationErrorMessage = nil
        lastError = nil
        defer { isUpdatingComposerConfiguration = false }

        do {
            let response = try await client.updateSession(
                id: sessionID,
                workspace: workspace,
                model: currentModel,
                modelProvider: currentModelProvider
            )

            currentWorkspace = workspace
            if let session = response.session {
                applyServerWorkspace(session.workspace, name: session.workspaceName, placeLabel: session.placeLabel)
            }
            if let session = response.session, session.model != nil { currentModelOptionID = session.modelOptionID }
            currentModel = response.session?.model ?? currentModel
            currentModelProvider = response.session?.modelProvider ?? currentModelProvider
            return true
        } catch {
            currentWorkspace = previousWorkspace
            lastError = error
            composerConfigurationErrorMessage = error.localizedDescription
            return false
        }
    }

    /// Owner pickers share admission fences, lifecycle ownership and refusal reconciliation.
    private func mutateOwnerConfiguration(operation: String, payload: [String: JSONValue]) async -> Bool {
        guard !isUpdatingComposerConfiguration, !isViewingCachedData,
              requestedOwnerReasoningEffort == nil,
              let id = sessionID, let owner = ownerAttachment, owner.isAttached,
              let revision = owner.revision, let generation = owner.executionGeneration else { return false }
        let ownership = sendOwnershipGeneration
        let reasoningIntent = operation == "reasoning" ? payload["effort"] : payload["reasoning"]
        if let reasoningIntent { pendingOwnerReasoningSelection = (reasoningIntent, id, ownership, nil) }
        isUpdatingComposerConfiguration = true
        modelSwitchConfirmation = nil
        composerConfigurationErrorMessage = nil
        lastError = nil
        if operation == "model" { offeredOwnerModelConfirmation = nil }
        defer {
            if pendingOwnerReasoningSelection?.ownership == ownership,
               pendingOwnerReasoningSelection?.sessionID == id,
               pendingOwnerReasoningSelection?.readFloor == nil { pendingOwnerReasoningSelection = nil }
            isUpdatingComposerConfiguration = false
        }
        do {
            let response = try await client.ownerAction(sessionID: id, operation: operation, payload: payload,
                                                        expectedRevision: revision, executionGeneration: generation)
            guard ownership == sendOwnershipGeneration, sessionID == id, !Task.isCancelled else { return false }
            guard let session = response.session, session.sessionId == id, session.ownerAttachment != nil,
                  operation != "reasoning" || session.ownerAttachment?.reasoningControl != nil,
                  operation != "model" || Self.nonEmpty(session.model) != nil,
                  operation != "workspace" || Self.nonEmpty(session.workspace) != nil else {
                throw APIError.decoding(underlying: DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Owner update omitted its authoritative session")))
            }
            applyOwnerConfigurationSession(session)
            if operation == "model", let change = session.ownerAttachment?.modelChange {
                return change.state == "applied"
            }
            return true
        } catch {
            guard ownership == sendOwnershipGeneration, sessionID == id, !Task.isCancelled else { return false }
            if reasoningIntent != nil {
                if !APIError.isDefinitiveWriteFailure(error) {
                    pendingOwnerReasoningSelection?.readFloor = sessionLoadRequestGeneration
                }
                // A refusal can omit the current effort. Read the session even during a run, without replaying the write.
                await readOwnerConfigurationSession(id: id, ownership: ownership)
            } else {
                await reconcileOwnerRefusal(error, modelContext: runStatusCacheContext)
            }
            guard ownership == sendOwnershipGeneration, sessionID == id, !Task.isCancelled else { return false }
            lastError = error
            composerConfigurationErrorMessage = error.localizedDescription
            return false
        }
    }

    private func readOwnerConfigurationSession(id: String, ownership: Int) async {
        let attachmentAtRead = ownerAttachment
        guard let refreshed = try? await client.session(id: id, includeMessages: false).session,
              refreshed.sessionId == id, ownership == sendOwnershipGeneration, sessionID == id,
              ownerAttachment == attachmentAtRead, !Task.isCancelled else { return }
        applyOwnerConfigurationSession(refreshed)
    }

    private func applyOwnerConfigurationSession(_ session: SessionDetail) {
        applyReadOnlyState(from: session)
        applyPromptCache(from: ContextWindowSnapshot(session: session))
        if let model = session.model {
            currentModel = model
            currentModelOptionID = session.modelOptionID
            currentModelProvider = session.modelProvider
        }
        applyServerWorkspace(session.workspace, name: session.workspaceName, placeLabel: session.placeLabel)
    }

    private func presentOwnerModelConfirmation() {
        guard let id = sessionID, let change = ownerAttachment?.modelChange, change.state == "confirmation_required",
              let token = change.confirm, let model = change.model else {
            if let offered = offeredOwnerModelConfirmation, modelSwitchConfirmation == offered { modelSwitchConfirmation = nil }
            offeredOwnerModelConfirmation = nil
            return
        }
        guard offeredOwnerModelConfirmation?.sessionID != id || offeredOwnerModelConfirmation?.confirmToken != token else { return }
        let confirmation = ModelSwitchConfirmation(warnings: [], message: change.message,
            sessionID: id, workspace: nil, model: model, provider: change.provider, confirmToken: token,
            reasoningEffort: change.reasoning)
        offeredOwnerModelConfirmation = confirmation
        modelSwitchConfirmation = confirmation
    }

    public func switchProfile(
        _ profile: ProfileSummary,
        startNewSession: Bool,
        recordsInteraction: Bool = true
    ) async -> ProfileSwitchOutcome? {
        if recordsInteraction {
            composerConfigurationInteractionGeneration &+= 1
        }
        guard !isViewingCachedData else {
            composerConfigurationErrorMessage = String(localized: "Reconnect to the server to change profiles.")
            return nil
        }

        guard activeStreamID == nil, !isSendingVoiceNote, !isStartingChat, !attachmentCoordinator.isUploadingAttachment else {
            composerConfigurationErrorMessage = String(localized: "Wait for the current response to finish before changing profiles.")
            return nil
        }

        guard let profileName = profile.normalizedName else {
            composerConfigurationErrorMessage = String(localized: "The server did not provide a profile name.")
            return nil
        }

        if !startNewSession, !isProfileSelectionFromCache, isSelectedProfile(profile) {
            return nil
        }

        suspendMediaPreparation()
        isUpdatingComposerConfiguration = true
        composerConfigurationErrorMessage = nil
        lastError = nil
        defer { isUpdatingComposerConfiguration = false }

        do {
            let response = try await client.switchProfile(name: profileName)
            profileOptions = response.profiles ?? profileOptions
            selectedProfileName = response.active ?? profileName
            currentProfile = selectedProfileName
            // An operation belongs to the profile that opened it.
            pendingActionCoordinator.resetConnectionOperation()
            isProfileSelectionFromCache = false

            if let defaultWorkspace = response.defaultWorkspace, !defaultWorkspace.isEmpty {
                currentWorkspace = defaultWorkspace
            }

            if let defaultModel = response.defaultModel, !defaultModel.isEmpty {
                currentModel = defaultModel
                currentModelProvider = Self.nonEmpty(profile.provider)
                currentModelOptionID = nil
            }
            pendingExplicitModelPick = false
            if !hasSession {
                pendingNewChatSettings = ChatDraftSettings(profileName: selectedProfileName, workspacePath: currentWorkspace)
                sessionToolsets = nil
            }

            await loadComposerConfiguration()

            guard startNewSession, hasSession else {
                return ProfileSwitchOutcome(session: nil)
            }

            let newSessionResponse = try await client.createSession(
                workspace: currentWorkspace,
                model: currentModel,
                modelProvider: requestModelProvider,
                profile: requestProfileName
            )

            guard let session = newSessionResponse.session else {
                composerConfigurationErrorMessage = String(localized: "The server did not return the new profile session.")
                return nil
            }

            return ProfileSwitchOutcome(session: SessionSummary(from: session))
        } catch {
            lastError = error
            composerConfigurationErrorMessage = error.localizedDescription
            return nil
        }
    }

    @discardableResult
    public func selectReasoningEffort(
        _ effort: String?,
        recordsInteraction: Bool = true
    ) async -> Bool {
        if recordsInteraction {
            composerConfigurationInteractionGeneration &+= 1
        }
        let selectedEffort = effort?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard selectedEffort != "" else { return false }

        guard !isViewingCachedData else {
            composerConfigurationErrorMessage = String(localized: "Reconnect to the server to change reasoning.")
            return false
        }

        if let ownerAttachment {
            guard let control = ownerAttachment.reasoningControl,
                  selectedEffort.map(control.canSet) ?? control.canReset else {
                composerConfigurationErrorMessage = String(localized: "Reasoning changes are unavailable.")
                return false
            }
            return await mutateOwnerConfiguration(operation: "reasoning", payload: ["effort": selectedEffort.map(JSONValue.string) ?? .null])
        }

        guard let selectedEffort else { return false }
        guard activeStreamID == nil else {
            composerConfigurationErrorMessage = String(localized: "Wait for the current response to finish before changing reasoning.")
            return false
        }

        guard !isUpdatingComposerConfiguration else { return false }
        if pendingReasoningSelection != nil {
            guard await reconcileRequestedReasoningEffort() != nil else { return false }
        }
        guard selectedEffort != selectedReasoningEffort else { return false }

        if !hasSession {
            selectedReasoningEffort = selectedEffort
            pendingNewChatSettings.reasoningEffort = selectedEffort
            composerConfigurationErrorMessage = nil
            return true
        }

        guard let targetSessionID = sessionID else { return false }
        let ownership = sendOwnershipGeneration
        pendingReasoningSelection = (selectedEffort, targetSessionID, ownership, false)
        reasoningGatingFetchToken += 1
        isUpdatingComposerConfiguration = true
        composerConfigurationErrorMessage = nil
        lastError = nil
        defer {
            isUpdatingComposerConfiguration = false
            if pendingReasoningSelection?.ownership == ownership, pendingReasoningSelection?.sessionID == targetSessionID,
               pendingReasoningSelection?.needsReadback == false {
                pendingReasoningSelection?.needsReadback = true
            }
        }

        do {
            let response = try await client.saveReasoningEffort(selectedEffort, sessionID: targetSessionID)
            guard ownership == sendOwnershipGeneration, sessionID == targetSessionID, !Task.isCancelled else { return false }
            selectedReasoningEffort = response.effectiveEffort ?? selectedEffort
            return true
        } catch {
            guard ownership == sendOwnershipGeneration, sessionID == targetSessionID, !Task.isCancelled else { return false }
            if APIError.isDefinitiveWriteFailure(error) {
                pendingReasoningSelection = nil
            } else {
                pendingReasoningSelection?.needsReadback = true
                if let applied = await reconcileRequestedReasoningEffort(), applied { return true }
            }
            lastError = error
            composerConfigurationErrorMessage = error.localizedDescription
            return false
        }
    }

    /// Mirrors model selection recovery: keep the intent until a scoped, current read establishes its outcome.
    private func reconcileRequestedReasoningEffort() async -> Bool? {
        guard let pending = pendingReasoningSelection else { return nil }
        guard requestedReasoningEffort != nil else { pendingReasoningSelection = nil; return false }
        guard pending.needsReadback else { return nil }
        reasoningGatingFetchToken += 1
        let token = reasoningGatingFetchToken
        guard let status = try? await client.reasoning(model: currentModel, provider: currentModelProvider, sessionID: pending.sessionID),
              let serverEffort = status.effectiveEffort,
              token == reasoningGatingFetchToken, pending.ownership == sendOwnershipGeneration,
              pending.sessionID == sessionID, pendingReasoningSelection?.effort == pending.effort,
              !Task.isCancelled else { return nil }
        selectedReasoningEffort = serverEffort
        supportedReasoningEfforts = status.effortOptions
        supportsReasoningEffort = status.supportsReasoningEffort
        let applied = serverEffort == pending.effort
        if applied { composerConfigurationErrorMessage = nil }
        return applied
    }

    /// Restores one new-chat settings snapshot only while the configuration
    /// remains untouched. Profile owns the defaults for the remaining fields,
    /// so a missing or rejected profile stops the whole replay rather than
    /// projecting its model/workspace/reasoning choices onto another profile.
    public func restoreDraftSettings(
        _ rawSettings: ChatDraftSettings,
        expectedInteractionGeneration: Int
    ) async {
        guard canContinueDraftSettingsRestore(expectedInteractionGeneration) else { return }
        let pendingMessageID = pendingFirstMessageID ?? pendingVoiceDraft?.id
        let hasOnlyPendingFirstMessage = pendingMessageID != nil
            && messages.allSatisfy { $0.messageId == pendingMessageID }
        guard messages.isEmpty || hasOnlyPendingFirstMessage, activeStreamID == nil else { return }
        let settings = rawSettings.normalized()

        if let profileName = settings.profileName {
            guard let option = profileOptions.first(where: { $0.normalizedName == profileName }) else {
                return
            }
            if !isSelectedProfile(option) {
                let outcome = await switchProfile(
                    option,
                    startNewSession: false,
                    recordsInteraction: false
                )
                guard outcome != nil,
                      canContinueDraftSettingsRestore(expectedInteractionGeneration),
                      isSelectedProfile(option) else {
                    return
                }
            }
        }

        guard canContinueDraftSettingsRestore(expectedInteractionGeneration) else { return }
        if let modelID = settings.modelID,
           let option = draftModelOption(settings, modelID: modelID),
           !option.isSelected(optionID: currentModelOptionID, modelID: currentModel, providerID: currentModelProvider) {
            _ = await selectComposerModel(option, recordsInteraction: false)
            guard canContinueDraftSettingsRestore(expectedInteractionGeneration) else { return }
        }

        if let workspace = settings.workspacePath,
           workspace != currentWorkspace,
           workspaceRoots.contains(where: { $0.path == workspace }) {
            _ = await selectWorkspacePath(workspace, recordsInteraction: false)
            guard canContinueDraftSettingsRestore(expectedInteractionGeneration) else { return }
        }

        if let effort = settings.reasoningEffort,
           effort != selectedReasoningEffort,
           showsReasoningEffortControl {
            let supportedEfforts = supportedReasoningEfforts
            if supportedEfforts == nil || supportedEfforts?.contains(effort.lowercased()) == true {
                _ = await selectReasoningEffort(effort, recordsInteraction: false)
            }
        }
    }

    public func markComposerConfigurationInteraction() {
        composerConfigurationInteractionGeneration &+= 1
    }

    private func canContinueDraftSettingsRestore(_ expectedInteractionGeneration: Int) -> Bool {
        !Task.isCancelled
            && composerConfigurationInteractionGeneration == expectedInteractionGeneration
    }

    /// Saves and uploads a freshly staged file into the pending strip. Returns
    /// nil unless both the durable draft copy and server upload succeed.
    @discardableResult
    public func uploadAttachment(data: Data, filename: String, previewData: Data? = nil) async -> PendingAttachment? {
        await attachmentCoordinator.uploadAttachment(
            data: data,
            filename: filename,
            previewData: previewData
        )
    }

    public var attachmentStagingContext: String { "\(mediaGeneration)|\(attachmentContextID)" }

    @discardableResult
    public func stageAttachment(data: Data, filename: String, previewData: Data? = nil) async -> PendingAttachment? {
        await attachmentCoordinator.stageAttachment(data: data, filename: filename, previewData: previewData)
    }

    public func uploadStagedAttachments(ids: [UUID]? = nil) async { await attachmentCoordinator.uploadStagedAttachments(ids: ids) }
    public func retryAttachment(id: UUID) async {
        await attachmentCoordinator.retryPendingAttachment(id: id)
    }

    /// Re-uploads a restored draft attachment from its durable local copy,
    /// preserving the draft record's identity. Failure returns nil; a staged
    /// failed row owns its retry, while an unstaged record stays in the restore ledger.
    @discardableResult
    public func reuploadDraftAttachment(_ draftAttachment: ChatDraftAttachment, data: Data) async -> PendingAttachment? {
        await attachmentCoordinator.reuploadDraftAttachment(data: data, draftAttachment: draftAttachment)
    }

    func clearPendingAttachments() {
        attachmentCoordinator.clearPendingAttachments()
    }

    public func removePendingAttachment(id: UUID) {
        attachmentCoordinator.removePendingAttachment(id: id)
    }

    public func setUploadAttachmentError(_ message: String?) {
        attachmentCoordinator.setUploadAttachmentError(message)
    }

    public func attachmentImageData(path: String) async -> Data? {
        await attachmentCoordinator.attachmentImageData(path: path)
    }

    public func attachmentRawData(path: String) async -> Data? {
        if let note = pendingVoiceDraft, path == note.id || path == note.uploadedAttachment?.path {
            return try? await attachmentCoordinator.localData(named: note.file)
        }
        return await attachmentCoordinator.attachmentRawData(path: path)
    }

    public func transcriptMediaThumbnailData(for reference: TranscriptMediaReference) async -> Data? {
        await attachmentCoordinator.transcriptMediaThumbnailData(for: reference)
    }

    public func transcriptMediaData(for reference: TranscriptMediaReference) async -> Data? {
        await attachmentCoordinator.transcriptMediaData(for: reference)
    }

    public func loadMessages(
        modelContext: ModelContext? = nil,
        waitsForPendingMessageSend: Bool = true,
        isUserRefresh: Bool = false,
        isRoutineReconciliation: Bool = false
    ) async {
        await loadSession(modelContext: modelContext, waitsForPendingMessageSend: waitsForPendingMessageSend,
                          isUserRefresh: isUserRefresh, isRoutineReconciliation: isRoutineReconciliation)
    }

    /// Sends the first load's transcript request while the chat is still appearing (TAL-839). Only
    /// `loadInitialMessages` takes its response, so it is applied once the appearance completes; any other load,
    /// leaving the chat, or a run starting meanwhile discards it.
    public func prefetchInitialMessages() {
        guard initialTranscriptPrefetch == nil, sessionLoadRequestGeneration == 0, let sessionID else { return }
        // An external row's open already sent this read to verify the chat; it is reused, not repeated.
        let task = sessionListOwner?.takeOpenVerification(for: sessionID)
            ?? Task { [client] in try await Self.requestSessionLoad(sessionID, client: client) }
        initialTranscriptPrefetch = InitialTranscriptPrefetch(task: task, streamIDs: prefetchStreamIDs)
    }

    /// The chat open's first load: it takes the prefetched response and, like `refreshSession`, joins a load
    /// already in flight.
    public func loadInitialMessages(modelContext: ModelContext? = nil) async {
        if let joinableSessionLoad {
            await joinableSessionLoad.value
            return
        }
        let load = Task { await loadSession(modelContext: modelContext, adoptsInitialPrefetch: true) }
        joinableSessionLoad = load
        await load.value
        joinableSessionLoad = nil
    }

    /// This chat's run and its list row's, which a prefetched response must not predate.
    private var prefetchStreamIDs: [String?] {
        [activeStreamID, sessionListOwner?.sessions.first { $0.sessionId == sessionID }?.activeStreamId]
    }

    private func takeInitialTranscriptPrefetch(adopting: Bool) -> Task<SessionResponse, Error>? {
        guard let prefetch = initialTranscriptPrefetch else { return nil }
        initialTranscriptPrefetch = nil
        // A response read before a run started would look as if that run had already ended.
        guard adopting, prefetch.streamIDs == prefetchStreamIDs else {
            prefetch.task.cancel()
            return nil
        }
        return prefetch.task
    }

    /// TAL-1484: the reader has had the chat on screen for the dwell, so it counts as viewed through now and the next open
    /// names only rows after this one. The server records a position only from these reports, so they run whether or not
    /// this visit showed the rule.
    public func reportViewed() {
        guard hasReadServerTranscript, let sessionID else { return }
        hasReportedViewed = true
        let client = client
        Task { _ = try? await client.markSessionViewed(id: sessionID) }
    }

    /// Leaving or backgrounding a chat already reported viewed: the rows that arrived while it was open were seen too.
    public func reportViewedAgainIfReported() {
        guard hasReportedViewed else { return }
        reportViewed()
    }

    static func requestSessionLoad(_ sessionID: String, client: APIClient) async throws -> SessionResponse {
        try await client.session(
            id: sessionID,
            includeMessages: true,
            messageLimit: messagePageLimit,
            // Cold load only: widen the window to renderable-dense (upstream #3790) so a
            // tool-heavy session opens populated. "Load earlier" keeps the raw cap.
            expandRenderable: true
        )
    }

    private func loadSession(
        modelContext: ModelContext? = nil,
        waitsForPendingMessageSend: Bool = true,
        isUserRefresh: Bool = false,
        isRoutineReconciliation: Bool = false,
        adoptsInitialPrefetch: Bool = false,
        reactionReadScope: ReactionScope? = nil
    ) async {
        if let modelContext { runStatusCacheContext = modelContext }
        guard let sessionID else {
            errorMessage = String(localized: "The server did not provide a session ID.")
            return
        }
        let prefetch = takeInitialTranscriptPrefetch(adopting: adoptsInitialPrefetch)
        // A read issued during `/clear` would otherwise return the rows being cleared.
        if let clear = clearConversationTask { _ = await clear.value }

        let titleVersionAtFetch = sessionListOwner?.resourceMetadataVersion(for: sessionID)
        // A run sends its text once, so text awaiting its paced reveal joins the live row before the run's snapshot
        // (TAL-1645); a load with no run discards it.
        if activeStreamID != nil { flushPendingStreamingContent() } else { resetPendingStreamingContentBuffers() }
        latestServerLoadHadAssistantResponseAfterLatestUser = false
        let streamLoadPreparation = streamCoordinator.prepareForSessionLoad()
        sessionLoadRequestGeneration &+= 1
        let loadRequestGeneration = sessionLoadRequestGeneration
        activeSessionLoadRequestGenerations.insert(loadRequestGeneration)
        if isRoutineReconciliation || isSubmittingMessage || activeStreamID != nil {
            routineReconciliationLoadGenerations.insert(loadRequestGeneration)
            transcriptSyncPresentationGeneration &+= 1
        }
        isLoading = true
        if isUserRefresh {
            userRefreshLoadGenerations.insert(loadRequestGeneration)
        }
        errorMessage = nil
        cacheErrorMessage = nil
        lastError = nil
        defer {
            routineReconciliationLoadGenerations.remove(loadRequestGeneration)
            userRefreshLoadGenerations.remove(loadRequestGeneration)
            finishSessionLoadRequest(loadRequestGeneration)
            // An older load can still apply after a newer one fails, so loading lasts until the last ends.
            isLoading = !activeSessionLoadRequestGenerations.isEmpty
        }

        // Cache-first render (#289): capture the pre-reload window *before* painting
        // any cached transcript, so the network reconcile below replaces it cleanly
        // (no merge, no duplication). Then, on a cold open with a populated cache,
        // render the cached messages immediately so the loading skeleton never shows.
        let previousMessages = messages
        let previousMessagesOffset = messagesOffset
        let usesPrimedInitialCache = hasPrimedInitialCachedMessages && !previousMessages.isEmpty
        hasPrimedInitialCachedMessages = false
        let cacheFirstPlaceholder: [ChatMessage]
        if previousMessages.isEmpty, let modelContext {
            cacheFirstPlaceholder = renderCachedMessagesBeforeReload(
                sessionID: sessionID,
                modelContext: modelContext
            )
        } else if usesPrimedInitialCache {
            cacheFirstPlaceholder = previousMessages
        } else {
            cacheFirstPlaceholder = []
        }
        let renderedCacheFirst = !cacheFirstPlaceholder.isEmpty
        let steerChangesAtFetch = steerChangeCount
        let noticesChangesAtFetch = noticesChangeCount
        let connectionChangesAtFetch = pendingActionCoordinator.connectionChangeCount

        do {
            let response: SessionResponse
            if let prefetch {
                response = try await withTaskCancellationHandler { try await prefetch.value } onCancel: { prefetch.cancel() }
            } else {
                response = try await Self.requestSessionLoad(sessionID, client: client)
            }
            let session = response.session
            let loadedMessages = session?.messages ?? []
            let loadedActiveStreamID = session?.activeStreamId?.trimmingCharacters(in: .whitespacesAndNewlines)
            let reloadedMessages: [ChatMessage]
            if let modelContext {
                do {
                    let cachedMessages = try readTranscriptCache(server, sessionID, reactionProfile, modelContext)
                    reloadedMessages = Self.mergingLoadedMessages(
                        loadedMessages,
                        withCachedLocalOptimisticMessages: cachedMessages.messages
                    )
                } catch {
                    cacheErrorMessage = error.localizedDescription
                    reloadedMessages = loadedMessages
                }
            } else if let activeStreamIDBeforeLoad = streamLoadPreparation.activeStreamIDBeforeLoad,
                      loadedActiveStreamID == activeStreamIDBeforeLoad {
                // No persistence context, so the cache merge above cannot run and an
                // optimistic prompt the server has not persisted yet would vanish.
                // The same run is still authoritative, so carry it across the reload.
                // A different (or finished) run owns the transcript, so its rows win
                // instead.
                reloadedMessages = Self.insertingUnconfirmedLocalUserMessages(
                    from: previousMessages,
                    into: loadedMessages,
                    runningTurnID: activeStreamIDBeforeLoad
                )
            } else {
                reloadedMessages = loadedMessages
            }
            let canMergePendingMessageSend = waitsForPendingMessageSend
                && isStartingMessageSend
                && streamCoordinator.canApplySessionLoad(streamLoadPreparation)
            if waitsForPendingMessageSend {
                await waitForMessageSendToFinish()
            }
            await waitForNewerSessionLoadRequests(after: loadRequestGeneration)
            guard loadRequestGeneration > latestSettledSessionLoadRequestGeneration else { return }
            if let reactionReadScope {
                guard reactionScope == reactionReadScope, session?.sessionId == sessionID,
                      session?.profile.map({ $0 == reactionReadScope.profile }) != false else { return }
            }
            if canMergePendingMessageSend,
               !streamCoordinator.canApplySessionLoad(streamLoadPreparation) {
                guard let currentActiveStreamID = activeStreamID else { return }
                saveActiveStreamSnapshotIfNeeded()
                let currentMessages = messages
                let currentMessagesOffset = messagesOffset
                let loadStartMessageIDs = Set(previousMessages.compactMap(\.messageId))
                var mergedMessages = Self.mergingLoadedMessages(
                    reloadedMessages,
                    withCachedLocalOptimisticMessages: currentMessages
                )
                for message in currentMessages where Self.isLocalOptimisticUserMessage(message) {
                    guard let messageID = message.messageId,
                          !loadStartMessageIDs.contains(messageID),
                          !mergedMessages.contains(where: { $0.messageId == messageID })
                    else { continue }
                    Self.insertLocalOptimisticMessage(message, into: &mergedMessages)
                }
                applyReadOnlyState(from: session, noticesChangesAtFetch: noticesChangesAtFetch, connectionChangesAtFetch: connectionChangesAtFetch, sessionReadGeneration: loadRequestGeneration)
                serverConfirmsDeepTruncate = session?.confirmsDeepTruncate == true
                loadedClearGeneration = session?.clearGeneration
                let newerSteerRows = pendingSteerRows(changedAfter: steerChangesAtFetch)
                applyReloadedMessages(
                    mergedMessages,
                    from: session,
                    previousMessages: currentMessages,
                    previousMessagesOffset: currentMessagesOffset
                )
                restoreActiveStreamSnapshotIfAvailable(streamID: currentActiveStreamID)
                settleReactionWrites(from: session, readGeneration: loadRequestGeneration)
                applyServerPendingSteers(session?.pendingSteers, changedAfter: steerChangesAtFetch, newerRows: newerSteerRows)
                isViewingCachedData = false
                lastError = nil
                errorMessage = nil
                cacheCurrentMessages(sessionID: sessionID, modelContext: modelContext)
                requestCacheFirstReconcileScrollIfNeeded(cacheFirstPlaceholder)
                latestSettledSessionLoadRequestGeneration = loadRequestGeneration
                isConfirmingRunState = false
                return
            }
            guard streamCoordinator.canApplySessionLoad(streamLoadPreparation) else {
                // The run moved past this response, and every older response is staler still:
                // settle it so an older load parked on the send cannot apply afterwards.
                // It still answered, so it ends the first load's run-state check.
                latestSettledSessionLoadRequestGeneration = loadRequestGeneration
                isConfirmingRunState = false
                return
            }
            // The run kept streaming during the read, so its snapshot from the load's start misses those rows; the
            // stream's rows win until the run ends (TAL-1546).
            streamCoordinatorSaveSnapshotIfNeeded()
            streamCoordinator.applySessionActivityPhase(session?.activityPhase)
            // After load arbitration only: a superseded response must not leave its
            // read-only flag behind once its transcript has been rejected.
            applyReadOnlyState(from: session, noticesChangesAtFetch: noticesChangesAtFetch, connectionChangesAtFetch: connectionChangesAtFetch, sessionReadGeneration: loadRequestGeneration)
            serverConfirmsDeepTruncate = session?.confirmsDeepTruncate == true
            loadedClearGeneration = session?.clearGeneration
            if !hasReadServerTranscript, let session {
                hasReadServerTranscript = true
                unreadFromMessageID = session.unreadFromMessageId
            }
            applyBranchedFrom(from: session, modelContext: modelContext)
            // The live stream names newer files than a detail read mid-run, so the detail only seeds the page.
            companionFocus.seed(session?.focusPath)
            let newerSteerRows = pendingSteerRows(changedAfter: steerChangesAtFetch)
            applyReloadedMessages(
                reloadedMessages,
                from: session,
                previousMessages: previousMessages,
                previousMessagesOffset: previousMessagesOffset
            )
            settleReactionWrites(from: session, readGeneration: loadRequestGeneration)
            requestCacheFirstReconcileScrollIfNeeded(cacheFirstPlaceholder)
            latestServerLoadHadAssistantResponseAfterLatestUser = Self.hasAssistantResponseAfterLatestUser(
                in: messages
            )
            responseCompletionNeedsTranscriptRefresh = false
            isViewingCachedData = false
            lastError = nil
            errorMessage = nil
            contextWindowSnapshot = session.map(ContextWindowSnapshot.init(session:))
            if let title = session?.title, titleVersionAtFetch == sessionListOwner?.resourceMetadataVersion(for: sessionID), ownsCurrentCache {
                displayTitle = Self.displayTitle(from: title)
            }
            setCompletedToolCallGroups(ToolCallGroup.groups(
                messages: messages,
                messageOffset: messagesOffset
            ))
            completedReasoningGroups = []
            liveAssistantActivity.removeAll()
            toolCallAnchorMessageID = nil
            reasoningAnchorMessageID = nil
            attachmentCoordinator.removeAllLocalPreviews()
            backgroundTurnStreamID = session?.activeTurnOrigin == "background" ? loadedActiveStreamID : nil
            streamCoordinator.reconcileSessionLoad(
                loadedActiveStreamID: loadedActiveStreamID,
                preparation: streamLoadPreparation,
                usedCacheFallback: false,
                runStartedAt: Self.activeRunStartDate(pendingStartedAt: session?.pendingStartedAt, messages: messages),
                compressionStartedAt: loadedActiveStreamID == nil ? nil : ChatStreamCoordinator.runStart(fromEpochSeconds: session?.compressionStartedAt),
                transcriptSeq: session?.transcriptSeq,
                runStatus: session?.runStatus,
                hasRunStatus: session?.hasRunStatus == true
            )
            if let modelContext {
                do {
                    try cacheMessagesIfCurrent(messages, sessionID: sessionID, in: modelContext)
                } catch {
                    cacheErrorMessage = error.localizedDescription
                }
            }
            followReportedCompressionJob(loadedActiveStreamID == nil ? session?.compressionStartedAt : nil)
            applyServerPendingSteers(session?.pendingSteers, changedAfter: steerChangesAtFetch, newerRows: newerSteerRows)
            latestSettledSessionLoadRequestGeneration = loadRequestGeneration
            isConfirmingRunState = false
        } catch {
            if waitsForPendingMessageSend {
                await waitForMessageSendToFinish()
            }
            await waitForNewerSessionLoadRequests(after: loadRequestGeneration)
            guard loadRequestGeneration > latestSettledSessionLoadRequestGeneration else { return }
            if let reactionReadScope, reactionScope != reactionReadScope { return }
            guard loadRequestGeneration > latestHandledSessionLoadFailureGeneration else { return }
            guard streamCoordinator.canApplySessionLoad(streamLoadPreparation) else { return }
            lastError = error
            latestServerLoadHadAssistantResponseAfterLatestUser = false
            if CacheFallbackPolicy.shouldUseCache(for: error), let modelContext {
                do {
                    let cachedMessages = try readTranscriptCache(server, sessionID, reactionProfile, modelContext)
                    if !cachedMessages.messages.isEmpty {
                        restoreCachedBranchedFrom(sessionID: sessionID, modelContext: modelContext)
                        restoreCachedTranscriptWindow(cachedMessages)
                        cachedRunStatus = try CacheStore.cachedRunStatus(serverURL: server, sessionID: sessionID, in: modelContext)
                        ownerAttachment = try CacheStore.cachedOwnerAttachment(serverURL: server, sessionID: sessionID, in: modelContext)
                        executionMode = try CacheStore.cachedExecutionMode(serverURL: server, sessionID: sessionID, in: modelContext)
                        latestServerLoadHadAssistantResponseAfterLatestUser = Self.hasAssistantResponseAfterLatestUser(
                            in: messages
                        )
                        responseCompletionNeedsTranscriptRefresh = false
                        isViewingCachedData = true
                        contextWindowSnapshot = nil
                        errorMessage = nil
                        setCompletedToolCallGroups([])
                        completedReasoningGroups = []
                        liveAssistantActivity.removeAll()
                        toolCallAnchorMessageID = nil
                        reasoningAnchorMessageID = nil
                        streamingAssistantMessageID = nil
                        attachmentCoordinator.removeAllLocalPreviews()
                        streamCoordinator.reconcileSessionLoad(
                            loadedActiveStreamID: nil,
                            preparation: streamLoadPreparation,
                            usedCacheFallback: true
                        )
                    } else {
                        if renderedCacheFirst {
                            revertCacheFirstPlaceholder(
                                cacheFirstPlaceholder,
                                to: previousMessages,
                                previousMessagesOffset: previousMessagesOffset
                            )
                        }
                        isViewingCachedData = false
                        errorMessage = error.localizedDescription
                    }
                } catch {
                    if renderedCacheFirst {
                        revertCacheFirstPlaceholder(
                            cacheFirstPlaceholder,
                            to: previousMessages,
                            previousMessagesOffset: previousMessagesOffset
                        )
                    }
                    cacheErrorMessage = error.localizedDescription
                    isViewingCachedData = false
                    errorMessage = lastError?.localizedDescription
                }
            } else {
                if renderedCacheFirst {
                    revertCacheFirstPlaceholder(
                        cacheFirstPlaceholder,
                        to: previousMessages,
                        previousMessagesOffset: previousMessagesOffset
                    )
                }
                isViewingCachedData = false
                errorMessage = error.localizedDescription
            }
            latestHandledSessionLoadFailureGeneration = loadRequestGeneration
            isConfirmingRunState = false
        }
    }

    /// Performs only the fast, local portion of an existing session's first
    /// load. The network reconcile is intentionally started by `ChatView` after
    /// its navigation appearance completes so rendering a richer transcript
    /// cannot stall the system push animation.
    public func prepareInitialMessageLoad(modelContext: ModelContext) {
        guard let sessionID else { return }

        isLoading = true
        if sessionLoadRequestGeneration == 0 {
            isConfirmingRunState = selectedRowIsStreaming != false
        }
        guard messages.isEmpty else { return }

        // A run this process already streamed keeps its live snapshot, which is newer
        // than the cache, so it paints first. The session load then keeps it (same
        // run) or replaces it (finished or replaced run).
        if selectedRowIsStreaming != false, let selectedRowActiveStreamID {
            restoreActiveStreamSnapshotIfAvailable(streamID: selectedRowActiveStreamID)
        }
        if messages.isEmpty {
            _ = renderCachedMessagesBeforeReload(sessionID: sessionID, modelContext: modelContext)
        }
        hasPrimedInitialCachedMessages = !messages.isEmpty
    }

    /// Cache-first render (#289): on a cold session open, paint the cached transcript
    /// immediately so the loading skeleton never appears, then let the in-flight
    /// `loadMessages` network reload reconcile silently in place. Keeps
    /// `isViewingCachedData` off because this is the success-expected window, not an
    /// offline failure — the offline indicator stays tied to a real network error.
    /// Returns the cached messages it rendered (empty if nothing was cached), so the
    /// caller can revert the placeholder if the reload surfaces an error instead of
    /// content — but only while the transcript is still that exact placeholder.
    private func renderCachedMessagesBeforeReload(
        sessionID: String,
        modelContext: ModelContext
    ) -> [ChatMessage] {
        let cachedMessages: (messages: [ChatMessage], messagesOffset: Int, hasOlderMessages: Bool, recentMessagesOffset: Int?)
        do {
            cachedMessages = try readTranscriptCache(server, sessionID, reactionProfile, modelContext)
        } catch {
            // A cache read failure must not block the normal network load; fall back
            // to the existing skeleton-until-network behavior.
            return []
        }

        guard !cachedMessages.messages.isEmpty else { return [] }

        restoreCachedBranchedFrom(sessionID: sessionID, modelContext: modelContext)
        restoreCachedTranscriptWindow(cachedMessages)
        isViewingCachedData = false
        return cachedMessages.messages
    }

    private func restoreCachedTranscriptWindow(
        _ window: (messages: [ChatMessage], messagesOffset: Int, hasOlderMessages: Bool, recentMessagesOffset: Int?)
    ) {
        messagesOffset = window.messagesOffset
        messages = window.messages
        hasOlderMessages = window.hasOlderMessages
        recentMessagesOffset = window.recentMessagesOffset
        recentHasOlderMessages = window.hasOlderMessages
    }

    private func requestCacheFirstReconcileScrollIfNeeded(_ placeholder: [ChatMessage]) {
        // A complete, unchanged cached paint already has its final position.
        guard !placeholder.isEmpty, messages != placeholder else { return }
        cacheFirstReconcileScrollToken += 1
    }

    /// Undo a cache-first placeholder (#289) when the reload fails without adopting
    /// the offline cache, so the existing error UI (empty transcript + message) shows
    /// instead of a stale cached transcript masquerading as live.
    private func revertCacheFirstPlaceholder(
        _ placeholder: [ChatMessage],
        to previousMessages: [ChatMessage],
        previousMessagesOffset: Int
    ) {
        // Only undo the cache-first paint if nothing mutated the transcript since the
        // prime (e.g. an optimistic send during the load window) — otherwise we'd wipe
        // in-flight local content while its send/stream is still running.
        guard messages == placeholder else { return }
        messages = previousMessages
        messagesOffset = previousMessagesOffset
        hasOlderMessages = previousMessagesOffset > 0
        if previousMessages.isEmpty {
            recentMessagesOffset = nil
            recentHasOlderMessages = false
        }
    }

    public func searchLandingRenderID(at absoluteIndex: Int, modelContext: ModelContext) async -> String? {
        guard absoluteIndex >= 0 else { return nil }
        while absoluteIndex < messagesOffset, !Task.isCancelled {
            let previousOffset = messagesOffset
            guard await loadOlderMessages(modelContext: modelContext), messagesOffset < previousOffset else { return nil }
        }
        let index = absoluteIndex - messagesOffset
        guard !Task.isCancelled, messages.indices.contains(index) else { return nil }
        // A server message can be displayed as one segment of a grouped assistant turn.
        let key = TranscriptMessage.serverRowKey(for: messages[index], absoluteIndex: absoluteIndex)
        return displayedTranscriptMessages.first { $0.shows(rowKey: key) }?.renderID
    }

    @discardableResult
    public func loadOlderMessages(modelContext: ModelContext? = nil, beforePrepend: @MainActor () -> Void = {}) async -> Bool {
        guard let sessionID else {
            errorMessage = String(localized: "The server did not provide a session ID.")
            return false
        }

        let titleVersionAtFetch = sessionListOwner?.resourceMetadataVersion(for: sessionID)
        guard !isLoadingOlderMessages, hasOlderMessages else {
            return false
        }

        guard messagesOffset > 0 else {
            hasOlderMessages = false
            return false
        }

        // Reveal already-received stream text instead of dropping it; the replay
        // dedup counters stay valid because flushing only moves pending content
        // into the transcript.
        flushPendingStreamingContent()
        let messageBefore = messagesOffset
        isLoadingOlderMessages = true
        errorMessage = nil
        cacheErrorMessage = nil
        lastError = nil
        defer { isLoadingOlderMessages = false }
        let clearCountAtFetch = transcriptClearCount

        do {
            let response = try await client.session(
                id: sessionID,
                includeMessages: true,
                messageLimit: Self.messagePageLimit,
                messageBefore: messageBefore
            )
            guard !Task.isCancelled, clearCountAtFetch == transcriptClearCount else { return false }
            guard let session = response.session else {
                hasOlderMessages = false
                return false
            }

            // Pagination is outside session-load arbitration, so it must not
            // refresh read-only state; the cold load and live paths own that.
            let olderMessages = session.messages ?? []
            let mergedMessages = Self.prependingOlderMessages(olderMessages, to: messages)
            let didAddMessages = mergedMessages.count > messages.count
            if didAddMessages { beforePrepend() }
            withDeferredTranscriptMapping {
                messages = mergedMessages
                latestServerLoadHadAssistantResponseAfterLatestUser = Self.hasAssistantResponseAfterLatestUser(
                    in: messages
                )
                responseCompletionNeedsTranscriptRefresh = false
                updateOlderMessagePagination(from: session, loadedMessageCount: messages.count, preservingRecentWindow: true)
            }
            isViewingCachedData = false
            // Older-message pages may omit the current cache status.
            contextWindowSnapshot = ContextWindowSnapshot(session: session).withPromptCache(contextWindowSnapshot?.promptCache)
            if let title = session.title, titleVersionAtFetch == sessionListOwner?.resourceMetadataVersion(for: sessionID), ownsCurrentCache {
                displayTitle = Self.displayTitle(from: title)
            }
            applyServerWorkspace(session.workspace, name: session.workspaceName, placeLabel: session.placeLabel)
            if session.model != nil { currentModelOptionID = session.modelOptionID }
            currentModel = session.model ?? currentModel
            currentModelProvider = session.modelProvider ?? currentModelProvider
            currentProfile = session.profile ?? currentProfile
            setCompletedToolCallGroups(ToolCallGroup.groups(
                messages: messages,
                messageOffset: messagesOffset
            ))
            completedReasoningGroups = []

            if let modelContext {
                do {
                    try cacheMessagesIfCurrent(messages, sessionID: sessionID, in: modelContext)
                } catch {
                    cacheErrorMessage = error.localizedDescription
                }
            }

            return didAddMessages
        } catch {
            guard !Task.isCancelled, !APIError.isCancellation(error) else { return false }
            lastError = error
            errorMessage = error.localizedDescription
            return false
        }
    }

    public func actionContext(for message: ChatMessage, visibleIndex: Int) -> MessageActionContext? {
        guard !message.isLocalSteeringHint, message.steer == nil else { return nil }
        return MessageActionContext(
            message: message,
            visibleIndex: visibleIndex,
            messagesOffset: messagesOffset
        )
    }

    nonisolated static func precedingUserMessageText(
        in messages: [ChatMessage],
        beforeVisibleIndex visibleIndex: Int
    ) -> String? {
        guard !messages.isEmpty, visibleIndex > 0 else { return nil }

        let startIndex = min(visibleIndex - 1, messages.count - 1)
        guard startIndex >= 0 else { return nil }

        for index in stride(from: startIndex, through: 0, by: -1) {
            let message = messages[index]
            guard message.role == "user" else { continue }

            let text = message.content?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let text, !text.isEmpty {
                return text
            }
        }

        return nil
    }

    nonisolated static func mergingLoadedMessages(
        _ loadedMessages: [ChatMessage],
        withCachedLocalOptimisticMessages cachedMessages: [ChatMessage]
    ) -> [ChatMessage] {
        // One lookup per loaded reply: scanning the cache for each made every load of a long cached transcript
        // quadratic (TAL-1678). The latest cached copy of an id wins, as the scan's `last(where:)` did.
        let cachedAssistants = Dictionary(
            cachedMessages.lazy.filter { $0.role == "assistant" }.map { ($0.id, $0) },
            uniquingKeysWith: { _, latest in latest }
        )
        let serverMergedMessages = loadedMessages.map { loadedMessage in
            guard loadedMessage.role == "assistant",
                  let cachedMessage = cachedAssistants[loadedMessage.id]
            else { return loadedMessage }

            var merged = loadedMessage
            merged.toolCalls = loadedMessage.toolCalls ?? cachedMessage.toolCalls
            merged.contentParts = loadedMessage.contentParts ?? cachedMessage.contentParts
            merged.reasoning = loadedMessage.reasoning ?? cachedMessage.reasoning
            merged.reasoningTitles = loadedMessage.reasoningTitles ?? cachedMessage.reasoningTitles
            merged.activityScene = loadedMessage.activityScene ?? cachedMessage.activityScene
            merged.fillTurnMetrics(from: cachedMessage)
            merged.turnId = loadedMessage.turnId ?? cachedMessage.turnId
            merged.steer = loadedMessage.steer ?? cachedMessage.steer
            return merged
        }
        let mergedMessages = preservingLocalSteeringTurns(
            serverMergedMessages,
            cachedMessages: cachedMessages
        )
        return insertingUnconfirmedLocalUserMessages(
            from: cachedMessages,
            into: mergedMessages
        )
    }

    /// Re-inserts the local optimistic user rows the reloaded transcript has not
    /// confirmed yet, so a prompt in flight renders exactly once.
    ///
    /// A contextless reload passes the `runningTurnID` its newest prompt started. Current Web stamps that
    /// prompt's row with it as `_turn_id`, so identity decides. For an older server, rows the device showed
    /// before a prompt cannot confirm it, so a just-answered identical turn ("continue", then "continue"
    /// again) cannot stand in for it.
    nonisolated private static func insertingUnconfirmedLocalUserMessages(
        from localMessages: [ChatMessage],
        into loadedMessages: [ChatMessage],
        runningTurnID: String? = nil
    ) -> [ChatMessage] {
        let isPrompt = { (message: ChatMessage) in
            isLocalOptimisticUserMessage(message) && !message.isLocalSteeringHint
        }
        let runningPromptIndex = localMessages.lastIndex(where: isPrompt)
        // Contextless only: a loaded row confirms one prompt, so an earlier prompt that is still optimistic
        // claims its own persisted copy before a repeat can match it.
        var claimedLoadedIndices = Set<Int>()
        var unconfirmedMessages: [ChatMessage] = []
        for index in localMessages.indices where isPrompt(localMessages[index]) {
            var excludedLoadedIndices = claimedLoadedIndices
            // The newest loaded row the device showed before the prompt: every row after it is newer.
            var shownBoundary: Int?
            if runningTurnID != nil {
                // Each shown row claims the oldest loaded row with its key, so keyless rows match by place.
                var unclaimedShownRows = Dictionary(
                    localMessages[..<index].compactMap(shownRowKey).map { ($0, 1) },
                    uniquingKeysWith: +
                )
                for (loadedIndex, loadedMessage) in loadedMessages.enumerated()
                where !claimedLoadedIndices.contains(loadedIndex) {
                    guard let key = shownRowKey(loadedMessage), let count = unclaimedShownRows[key], count > 0
                    else { continue }
                    unclaimedShownRows[key] = count - 1
                    shownBoundary = loadedIndex
                }
                if let shownBoundary { excludedLoadedIndices.formUnion(0...shownBoundary) }
            }
            if let confirmingIndex = equivalentUserMessageIndex(
                in: loadedMessages,
                excluding: excludedLoadedIndices,
                localMessage: localMessages[index],
                turnID: index == runningPromptIndex ? runningTurnID : nil,
                comparesClocks: shownBoundary == nil
            ) {
                if runningTurnID != nil { claimedLoadedIndices.insert(confirmingIndex) }
            } else {
                unconfirmedMessages.append(localMessages[index])
            }
        }

        guard !unconfirmedMessages.isEmpty else {
            return loadedMessages
        }

        return unconfirmedMessages.reduce(into: loadedMessages) { partialMessages, localMessage in
            insertLocalOptimisticMessage(localMessage, into: &partialMessages)
        }
    }

    /// The server persists a steer as a hidden `_steer` row once the Agent takes it and renders it from the turn's
    /// scene when the turn completes. While the stream is live the local hint is its only rendering, so every hint
    /// survives; afterwards only hints the server has neither taken nor persisted do, after the in-flight turn's rows.
    nonisolated private static func preservingLocalSteeringTurns(
        _ loadedMessages: [ChatMessage],
        cachedMessages: [ChatMessage],
        streamIsActive: Bool = false
    ) -> [ChatMessage] {
        let persistedSteerIDs = Set(loadedMessages.compactMap(\.persistedSteerID))
        let pendingHints = cachedMessages.filter { message in
            message.isLocalSteeringHint
                && (streamIsActive || (
                    message.steeringHintState != .consumed
                        && message.messageId.map(persistedSteerIDs.contains) != true
                ))
        }
        return pendingHints.isEmpty ? loadedMessages : loadedMessages + pendingHints
    }

    nonisolated private static func isOrdinaryUserTurnBoundary(_ message: ChatMessage) -> Bool {
        TranscriptTurnClassifier.isUserTurnBoundary(message) && !message.isLocalSteeringHint
    }

    nonisolated private static func prependingOlderMessages(
        _ olderMessages: [ChatMessage],
        to currentMessages: [ChatMessage]
    ) -> [ChatMessage] {
        guard !olderMessages.isEmpty else { return currentMessages }

        var seenIDs = Set(currentMessages.map(\.id))
        var uniqueOlderMessages: [ChatMessage] = []
        uniqueOlderMessages.reserveCapacity(olderMessages.count)

        for message in olderMessages {
            guard seenIDs.insert(message.id).inserted else { continue }
            uniqueOlderMessages.append(message)
        }

        return uniqueOlderMessages + currentMessages
    }

    private func applyReloadedMessages(
        _ reloadedMessages: [ChatMessage],
        from session: SessionDetail?,
        previousMessages: [ChatMessage],
        previousMessagesOffset: Int
    ) {
        withDeferredTranscriptMapping {
            defer {
                let recentOffset = max(messagesOffset, Self.resolvedMessagesOffset(from: session, loadedMessageCount: reloadedMessages.count))
                recentMessagesOffset = recentOffset
                recentHasOlderMessages = recentOffset > 0 || session?.messagesTruncated == true
                if let note = pendingVoiceDraft,
                   let local = previousMessages.first(where: { $0.id == note.id }) {
                    // A repeated transcript and display filename are not a receipt. Require the unique
                    // uploaded path as well before releasing bytes after an uncertain start.
                    let uploadedKey = MessageAttachment(path: note.uploadedAttachment?.path).identityKey
                    let serverMessages = (session?.messages ?? []).filter { message in
                        guard let uploadedKey else { return false }
                        return (message.attachments ?? []).contains { MessageAttachment(path: $0.path).identityKey == uploadedKey }
                    }
                    if note.uncertainStart, Self.equivalentUserMessageIndex(
                        in: serverMessages, excluding: [], localMessage: local, turnID: nil, comparesClocks: true
                    ) != nil {
                        pendingVoiceDraft = nil
                        messages.removeAll { $0.id == note.id }
                        Task { await attachmentCoordinator.deleteDraftCopy(named: note.file) }
                    } else if !messages.contains(where: { $0.id == note.id }) {
                        Self.insertLocalOptimisticMessage(local, into: &messages)
                    }
                }
            }
            let reloadedMessagesOffset = Self.resolvedMessagesOffset(
                from: session,
                loadedMessageCount: reloadedMessages.count
            )

            let nextMessages: [ChatMessage]
            if let expandedMessages = Self.mergingReloadedMessages(
                reloadedMessages,
                intoCurrentMessages: previousMessages,
                currentMessagesOffset: previousMessagesOffset,
                reloadedMessagesOffset: reloadedMessagesOffset
            ) {
                nextMessages = expandedMessages
                messagesOffset = previousMessagesOffset
                hasOlderMessages = previousMessagesOffset > 0
            } else if let trimmedMessages = Self.trimmingReloadedMessages(
                reloadedMessages,
                toPreserveCurrentMessages: previousMessages,
                currentMessagesOffset: previousMessagesOffset,
                reloadedMessagesOffset: reloadedMessagesOffset
            ) {
                nextMessages = trimmedMessages
                messagesOffset = previousMessagesOffset
                hasOlderMessages = previousMessagesOffset > 0 || session?.messagesTruncated == true
            } else {
                nextMessages = reloadedMessages
                updateOlderMessagePagination(from: session, loadedMessageCount: nextMessages.count)
            }
            // An unchanged reconciliation keeps the existing message storage and realized rows.
            if messages != nextMessages { messages = nextMessages }
        }
    }

    nonisolated private static func mergingReloadedMessages(
        _ reloadedMessages: [ChatMessage],
        intoCurrentMessages currentMessages: [ChatMessage],
        currentMessagesOffset: Int,
        reloadedMessagesOffset: Int
    ) -> [ChatMessage]? {
        guard currentMessagesOffset < reloadedMessagesOffset,
              let firstReloadedMessage = reloadedMessages.first,
              let overlapIndex = currentMessages.firstIndex(where: { $0.id == firstReloadedMessage.id }),
              overlapIndex > currentMessages.startIndex
        else {
            return nil
        }

        return Array(currentMessages[..<overlapIndex]) + reloadedMessages
    }

    /// Mid-session reloads (turn-end `.done`, the completion refresh, or a
    /// pull-to-refresh while reading) can come back with a *smaller*
    /// `_messages_offset` than the window on screen — the server widened the
    /// page, or `.done` omitted the offset entirely and it resolved to 0.
    /// Adopting that shrunken offset renumbers every positional
    /// `transcript:<absoluteIndex>` renderID, SwiftUI remounts the whole list,
    /// and a reader who scrolled up is dumped at the top of the session.
    ///
    /// When the reloaded window still contains the first message we're already
    /// showing at the absolute index implied by both offsets, drop the reloaded
    /// rows *before* that overlap and keep the current offset: rows on screen
    /// keep their renderIDs, and the tail is replaced with the
    /// server-authoritative content. Returns nil when the windows don't align
    /// (fall back to plain replacement).
    nonisolated private static func trimmingReloadedMessages(
        _ reloadedMessages: [ChatMessage],
        toPreserveCurrentMessages currentMessages: [ChatMessage],
        currentMessagesOffset: Int,
        reloadedMessagesOffset: Int
    ) -> [ChatMessage]? {
        guard reloadedMessagesOffset < currentMessagesOffset,
              let firstCurrentMessage = currentMessages.first
        else {
            return nil
        }

        let overlapIndex = currentMessagesOffset - reloadedMessagesOffset
        guard reloadedMessages.indices.contains(overlapIndex),
              reloadedMessages[overlapIndex].id == firstCurrentMessage.id
        else {
            return nil
        }

        return Array(reloadedMessages[overlapIndex...])
    }

    private func updateOlderMessagePagination(
        from session: SessionDetail?,
        loadedMessageCount: Int,
        preservingRecentWindow: Bool = false
    ) {
        let resolvedOffset = Self.resolvedMessagesOffset(
            from: session,
            loadedMessageCount: loadedMessageCount
        )
        messagesOffset = resolvedOffset
        hasOlderMessages = resolvedOffset > 0 || session?.messagesTruncated == true
        if !preservingRecentWindow {
            recentMessagesOffset = resolvedOffset
            recentHasOlderMessages = hasOlderMessages
        }
    }

    nonisolated private static func resolvedMessagesOffset(
        from session: SessionDetail?,
        loadedMessageCount: Int
    ) -> Int {
        if let messagesOffset = session?.messagesOffset {
            return max(0, messagesOffset)
        }

        guard session?.messagesTruncated == true,
              let messageCount = session?.messageCount
        else {
            return 0
        }

        return max(0, messageCount - loadedMessageCount)
    }

    nonisolated private static func mergingLoadedMessages(
        _ loadedMessages: [ChatMessage],
        withActiveStreamSnapshot snapshot: ActiveChatStreamSnapshot
    ) -> ActiveStreamMessageMerge {
        guard !snapshot.messages.isEmpty else {
            return ActiveStreamMessageMerge(
                messages: loadedMessages,
                streamingAssistantMessageID: latestAssistantMessageID(in: loadedMessages),
                usedSnapshotMessagesOffset: false
            )
        }

        guard let snapshotAssistantMessageID = snapshot.streamingAssistantMessageID,
              let snapshotAssistant = snapshot.messages.first(where: { $0.messageId == snapshotAssistantMessageID })
        else {
            if loadedMessages.isEmpty {
                return ActiveStreamMessageMerge(
                    messages: snapshot.messages,
                    streamingAssistantMessageID: latestAssistantMessageIDAfterLatestSteeringHint(
                        in: snapshot.messages
                    ),
                    usedSnapshotMessagesOffset: true
                )
            }

            let mergedMessages = preservingLocalSteeringTurns(
                loadedMessages,
                cachedMessages: snapshot.messages,
                streamIsActive: true
            )
            return ActiveStreamMessageMerge(
                messages: mergedMessages,
                streamingAssistantMessageID: latestAssistantMessageIDAfterLatestSteeringHint(
                    in: mergedMessages
                ),
                usedSnapshotMessagesOffset: false
            )
        }

        guard !loadedMessages.isEmpty else {
            return ActiveStreamMessageMerge(
                messages: snapshot.messages,
                streamingAssistantMessageID: snapshotAssistant.messageId,
                usedSnapshotMessagesOffset: true
            )
        }

        var mergedMessages = preservingLocalSteeringTurns(
            loadedMessages,
            cachedMessages: snapshot.messages,
            streamIsActive: true
        )
        let latestUserIndex = mergedMessages.lastIndex { $0.role == "user" }
        let assistantSearchRange: Range<Int>
        if let latestUserIndex {
            assistantSearchRange = mergedMessages.index(after: latestUserIndex)..<mergedMessages.endIndex
        } else {
            assistantSearchRange = mergedMessages.startIndex..<mergedMessages.endIndex
        }

        if let assistantIndex = assistantSearchRange.reversed().first(where: { mergedMessages[$0].role == "assistant" }) {
            let loadedAssistant = mergedMessages[assistantIndex]
            var merged = loadedAssistant
            merged.content = reconciledActiveStreamContent(
                loadedContent: loadedAssistant.content,
                snapshotContent: snapshotAssistant.content
            )
            merged.timestamp = loadedAssistant.timestamp ?? snapshotAssistant.timestamp
            merged.messageId = loadedAssistant.messageId ?? snapshotAssistant.messageId
            merged.name = loadedAssistant.name ?? snapshotAssistant.name
            merged.toolCallId = loadedAssistant.toolCallId ?? snapshotAssistant.toolCallId
            merged.toolUseId = loadedAssistant.toolUseId ?? snapshotAssistant.toolUseId
            merged.toolCalls = loadedAssistant.toolCalls ?? snapshotAssistant.toolCalls
            merged.contentParts = loadedAssistant.contentParts ?? snapshotAssistant.contentParts
            merged.reasoning = loadedAssistant.reasoning ?? snapshotAssistant.reasoning
            merged.reasoningTitles = loadedAssistant.reasoningTitles ?? snapshotAssistant.reasoningTitles
            merged.activityScene = loadedAssistant.activityScene ?? snapshotAssistant.activityScene
            merged.attachments = loadedAssistant.attachments ?? snapshotAssistant.attachments
            merged.fillTurnMetrics(from: snapshotAssistant)
            merged.turnId = loadedAssistant.turnId ?? snapshotAssistant.turnId
            merged.steer = loadedAssistant.steer ?? snapshotAssistant.steer
            mergedMessages[assistantIndex] = merged
            return ActiveStreamMessageMerge(
                messages: mergedMessages,
                streamingAssistantMessageID: mergedMessages[assistantIndex].messageId,
                usedSnapshotMessagesOffset: false
            )
        }

        if !messagesContainEquivalentMessage(mergedMessages, candidate: snapshotAssistant) {
            mergedMessages.append(snapshotAssistant)
        }

        return ActiveStreamMessageMerge(
            messages: mergedMessages,
            streamingAssistantMessageID: snapshotAssistant.messageId,
            usedSnapshotMessagesOffset: false
        )
    }

    nonisolated private static func reconciledActiveStreamContent(
        loadedContent: String?,
        snapshotContent: String?
    ) -> String? {
        let loaded = loadedContent ?? ""
        let snapshot = snapshotContent ?? ""

        if loaded.isEmpty {
            return snapshotContent
        }

        if snapshot.isEmpty {
            return loadedContent
        }

        if loaded.hasPrefix(snapshot) {
            return loadedContent
        }

        if snapshot.hasPrefix(loaded) {
            return snapshotContent
        }

        return loadedContent
    }

    nonisolated private static func messagesContainEquivalentMessage(
        _ messages: [ChatMessage],
        candidate: ChatMessage
    ) -> Bool {
        if let candidateID = candidate.messageId,
           messages.contains(where: { $0.messageId == candidateID }) {
            return true
        }

        let candidateContent = candidate.content?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard candidateContent?.isEmpty == false else { return false }

        return messages.contains { message in
            message.role == candidate.role &&
                message.content?.trimmingCharacters(in: .whitespacesAndNewlines) == candidateContent
        }
    }

    /// When the loaded session's in-flight turn started, for seeding the stream
    /// coordinator's run clock: the server's `pending_started_at` first, then the
    /// latest visible user turn's timestamp. Nil leaves the coordinator counting
    /// from when it discovered the stream.
    nonisolated private static func activeRunStartDate(
        pendingStartedAt: Double?,
        messages: [ChatMessage]
    ) -> Date? {
        ChatStreamCoordinator.runStart(fromEpochSeconds: pendingStartedAt)
            ?? ChatStreamCoordinator.runStart(
                fromEpochSeconds: messages.last(where: TranscriptTurnClassifier.isUserTurnBoundary)?.timestamp
            )
    }

    nonisolated private static func hasAssistantResponseAfterLatestUser(in messages: [ChatMessage]) -> Bool {
        guard !messages.isEmpty else { return false }

        let searchRange: Range<Int>
        if let latestUserIndex = messages.lastIndex(where: TranscriptTurnClassifier.isUserTurnBoundary) {
            searchRange = messages.index(after: latestUserIndex)..<messages.endIndex
        } else {
            searchRange = messages.startIndex..<messages.endIndex
        }

        return messages[searchRange].contains { message in
            guard message.role == "assistant", message.markerKind == nil, message.talariaActivity == nil else { return false }
            return hasAssistantResponseContent(message)
        }
    }

    nonisolated private static func hasAssistantResponseContent(_ message: ChatMessage) -> Bool {
        if message.content?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
            return true
        }

        if message.reasoning?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
            return true
        }

        if message.toolCalls?.isEmpty == false {
            return true
        }

        return hasAssistantContentParts(message.contentParts)
    }

    nonisolated private static func hasAssistantContentParts(_ parts: [JSONValue]?) -> Bool {
        guard let parts else { return false }

        return parts.contains { part in
            switch part {
            case .string(let value):
                return value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            case .object(let object):
                if case .string(let type)? = object["type"] {
                    switch type {
                    case "tool_use", "thinking", "reasoning", "redacted_thinking":
                        return true
                    case "text":
                        if case .string(let text)? = object["text"] {
                            return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                        }
                    default:
                        break
                    }
                }

                return false
            case .number, .bool, .array, .null:
                return false
            }
        }
    }

    nonisolated private static func remappedAnchorMessageID(
        _ anchorMessageID: String?,
        from snapshotStreamingAssistantMessageID: String?,
        to restoredStreamingAssistantMessageID: String?
    ) -> String? {
        guard let anchorMessageID,
              anchorMessageID == snapshotStreamingAssistantMessageID,
              snapshotStreamingAssistantMessageID != restoredStreamingAssistantMessageID
        else {
            return anchorMessageID
        }

        return restoredStreamingAssistantMessageID ?? anchorMessageID
    }

    nonisolated private static func isLocalOptimisticUserMessage(_ message: ChatMessage) -> Bool {
        message.role == "user" && message.messageId?.hasPrefix("local-") == true
    }

    /// A server row's identity across reloads: its `message_id`, else its role, server timestamp and content.
    nonisolated private static func shownRowKey(_ message: ChatMessage) -> String? {
        if let messageID = message.messageId {
            return messageID.hasPrefix("local-") ? nil : messageID
        }
        return "\(message.role ?? "")|\(message.timestamp.map { "\($0)" } ?? "")|\(message.content ?? "")"
    }

    nonisolated private static func equivalentUserMessageIndex(
        in loadedMessages: [ChatMessage],
        excluding excludedIndices: Set<Int>,
        localMessage: ChatMessage,
        turnID: String?,
        comparesClocks: Bool
    ) -> Int? {
        let localContent = normalizedUserMessageContent(localMessage)
        let localAttachmentKeys = attachmentKeys(for: localMessage)

        return loadedMessages.indices.first { loadedIndex in
            let loadedMessage = loadedMessages[loadedIndex]
            // The running turn's own stamped row stays eligible wherever the server placed it.
            let isRunningTurnRow = turnID != nil && loadedMessage.turnId == turnID
            guard isRunningTurnRow || !excludedIndices.contains(loadedIndex), loadedMessage.role == "user"
            else { return false }

            if loadedMessage.messageId == localMessage.messageId {
                return true
            }

            guard normalizedUserMessageContent(loadedMessage) == localContent else {
                return false
            }

            if !localAttachmentKeys.isEmpty {
                let loadedAttachmentKeys = attachmentKeys(for: loadedMessage)
                guard !loadedAttachmentKeys.isEmpty,
                      loadedAttachmentKeys.isSuperset(of: localAttachmentKeys)
                else {
                    return false
                }
            }

            // The running prompt's stamped turn, not the two clocks, decides on current Web.
            if let turnID, let loadedTurnID = loadedMessage.turnId {
                return loadedTurnID == turnID
            }

            // An older identical prompt ("continue") must not confirm a newer one. Past a shown boundary every
            // candidate is newer than the prompt's history, so the phone's and server's clocks are not compared.
            guard comparesClocks,
                  let localTimestamp = localMessage.timestamp,
                  let loadedTimestamp = loadedMessage.timestamp
            else {
                return true
            }

            return loadedTimestamp >= localTimestamp - 300
        }
    }

    nonisolated private static func insertLocalOptimisticMessage(
        _ localMessage: ChatMessage,
        into messages: inout [ChatMessage]
    ) {
        if !messages.contains(where: { $0.role == "user" }),
           let firstAssistantIndex = messages.firstIndex(where: { $0.role == "assistant" }) {
            messages.insert(localMessage, at: firstAssistantIndex)
            return
        }

        guard let localTimestamp = localMessage.timestamp,
              let insertionIndex = messages.firstIndex(where: { loadedMessage in
                  guard let loadedTimestamp = loadedMessage.timestamp else { return false }
                  return loadedTimestamp > localTimestamp
              })
        else {
            messages.append(localMessage)
            return
        }

        messages.insert(localMessage, at: insertionIndex)
    }

    nonisolated private static func latestAssistantMessageID(in messages: [ChatMessage]) -> String? {
        messages.last(where: { $0.role == "assistant" })?.messageId
    }

    nonisolated private static func latestAssistantMessageIDAfterLatestSteeringHint(
        in messages: [ChatMessage]
    ) -> String? {
        guard let steeringIndex = messages.lastIndex(where: \.isLocalSteeringHint) else {
            return latestAssistantMessageID(in: messages)
        }
        return messages[messages.index(after: steeringIndex)...]
            .last(where: { $0.role == "assistant" })?
            .messageId
    }

    nonisolated private static func latestAssistantAnchorID(in messages: [ChatMessage], messageOffset: Int?) -> String? {
        guard let index = messages.lastIndex(where: { $0.role == "assistant" }) else {
            return nil
        }

        return TranscriptTurnClassifier.anchorID(
            for: messages[index],
            at: index,
            messageOffset: messageOffset
        )
    }

    nonisolated static func deduplicatedReasoningTexts(_ texts: [String]) -> [String] {
        var seen: Set<String> = []

        return texts.compactMap { text in
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }

            let key = trimmed
                .components(separatedBy: .whitespacesAndNewlines)
                .filter { !$0.isEmpty }
                .joined(separator: " ")

            guard seen.insert(key).inserted else { return nil }
            return trimmed
        }
    }

    nonisolated private static func normalizedUserMessageContent(_ message: ChatMessage) -> String {
        (message.content ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    nonisolated private static func attachmentKeys(for message: ChatMessage) -> Set<String> {
        // Match on `MessageAttachment.identityKey` (lowercased basename): the
        // server returns attachment paths inconsistently on reload, so basename
        // matching is the only reliable way to dedupe an optimistic bubble
        // against its reloaded copy. See `identityKey` for the full rationale.
        Set((message.attachments ?? []).compactMap(\.identityKey))
    }

    /// `queuedAttachments` sends a queued message's own files; nil sends the composer's staged ones.
    /// New-chat startup runs after the pending row appears. Its file callback identifies only the
    /// original imports/restores, so files staged during the wait belong to the newer draft.
    public func sendMessage(
        _ draft: String,
        queuedAttachments: [PendingAttachment]? = nil,
        modelContext: ModelContext? = nil,
        waitForSession: (@MainActor () async -> Bool)? = nil,
        sessionAttachments: (@MainActor () -> [PendingAttachment])? = nil,
        onRunStarted: (@MainActor () -> Void)? = nil
    ) async -> Bool {
        await performMessageSend(
            draft, queuedAttachments: queuedAttachments, modelContext: modelContext, waitForSession: waitForSession,
            sessionAttachments: sessionAttachments, onRunStarted: onRunStarted
        ).didStart
    }

    private func performMessageSend(
        _ draft: String,
        queuedAttachments: [PendingAttachment]?,
        modelContext: ModelContext?,
        waitForSession: (@MainActor () async -> Bool)? = nil,
        sessionAttachments: (@MainActor () -> [PendingAttachment])? = nil,
        onRunStarted: (@MainActor () -> Void)? = nil
    ) async -> ChatSendOutcome {
        // Reentrancy guard, mirroring `sendVoiceNote`. It must run before
        // `prepareForSend` so a rejected send never consumes the composer's
        // staged attachments, and before `performChatSend` so a rejected caller
        // never reaches that method's `defer { isStartingChat = false }`.
        guard !isSubmittingMessage else { return ChatSendOutcome(didStart: false) }
        guard !isViewingCachedData else {
            sendErrorMessage = String(localized: "Reconnect to the server to send a message.")
            return ChatSendOutcome(didStart: false)
        }

        // The bare draft, as Web sends it: the server names attached files in the prompt (TAL-276),
        // so adding an `[Attached files: …]` line sent it to the agent twice (TAL-635). A textless
        // send is valid when it carries staged files: read them before `prepareForSend` consumes them.
        let message = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachmentsToSend = queuedAttachments ?? attachmentCoordinator.pendingAttachments
        let defersUploads = sessionID == nil && waitForSession != nil
        let readinessAttachments = defersUploads ? attachmentsToSend.filter { $0.uploadPhase != .staged } : attachmentsToSend
        if let error = attachmentSendReadinessError(readinessAttachments) {
            sendErrorMessage = error
            return ChatSendOutcome(didStart: false)
        }
        let hasSendableAttachments = attachmentsToSend.contains {
            !$0.path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        guard !message.isEmpty || hasSendableAttachments else { return ChatSendOutcome(didStart: false) }
        if hasSendableAttachments, ownerAttachment?.canAttach == false {
            sendErrorMessage = Self.ownerAttachmentsUnavailableMessage
            return ChatSendOutcome(didStart: false)
        }

        guard sessionID != nil || waitForSession != nil else {
            sendErrorMessage = String(localized: "The server did not provide a session ID.")
            return ChatSendOutcome(didStart: false)
        }

        let localMessageID = "local-\(UUID().uuidString)"
        let attachmentPreparation = attachmentCoordinator.prepareForSend(queuedAttachments, localMessageID: localMessageID,
                                                                         keepsPendingAttachments: defersUploads)

        return await performChatSend(
            sessionID: sessionID,
            localMessageID: localMessageID,
            // The optimistic row shows the draft and its attachments, which is what the server
            // replays once it strips its own marker, so the bubble keeps its look across a reload.
            displayContent: message,
            messageForAPI: message,
            attachmentPreparation: attachmentPreparation,
            // A queued message keeps its files in the queue when its send fails, not in the composer.
            restoresAttachmentsOnFailure: queuedAttachments == nil,
            modelContext: modelContext,
            waitForSession: waitForSession,
            sessionAttachments: sessionAttachments,
            onRunStarted: onRunStarted
        )
    }

    private struct VoiceNotePreparationError: LocalizedError {
        let message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }

    public func restoreVoiceNote(_ draft: ChatDraftVoiceNote) async {
        // Reading can fail transiently while device protection is locked; keep the receipt for retry.
        let resourcePrefix = attachmentResourceContextID
        guard pendingVoiceDraft == nil, !isSendingVoiceNote, draft.isValid,
              draft.context.hasPrefix(resourcePrefix), !Task.isCancelled else { return }
        pendingVoiceDraft = draft
        if !draft.uncertainStart { pendingVoiceDraft?.uploadedAttachment = nil }
        messages.removeAll { $0.id == draft.id }
        var message = ChatMessage(role: "user", content: draft.transcript ?? "", timestamp: draft.timestamp, messageId: draft.id,
                                  attachments: [pendingVoiceDraft?.uploadedAttachment ?? MessageAttachment(name: draft.filename, path: draft.id, mime: "audio/mp4", size: nil, isImage: false)])
        message.localVoicePhase = .failed(draft.context == attachmentContextID
            ? String(localized: "Voice note has not been sent. Try again.")
            : String(localized: "This voice note belongs to another profile. Switch back to retry, or remove it."))
        messages.append(message)
    }

    @discardableResult
    public func sendVoiceNote(audioData: Data, filename: String, modelContext: ModelContext? = nil,
                              waitForSession: (@MainActor () async -> Bool)? = nil,
                              onRunStarted: (@MainActor () -> Void)? = nil) async -> ChatSendOutcome {
        guard !isSubmittingMessage else { return ChatSendOutcome(didStart: false) }
        guard pendingVoiceDraft == nil else {
            let error = VoiceNotePreparationError(String(localized: "Retry or remove the unsent voice note before recording another."))
            setUploadAttachmentError(error.localizedDescription)
            return ChatSendOutcome(didStart: false, error: error)
        }
        guard !isViewingCachedData, sessionID != nil || waitForSession != nil, !audioData.isEmpty else { return ChatSendOutcome(didStart: false) }
        guard audioData.count <= PendingAttachment.maximumUploadBytes else {
            setUploadAttachmentError(PendingAttachment.uploadTooLargeMessage(filename: filename))
            return ChatSendOutcome(didStart: false)
        }
        isSendingVoiceNote = true
        let generation = mediaGeneration
        let context = attachmentContextID
        defer { finishVoiceNotePreparation() }
        do {
            let file = try await attachmentCoordinator.saveLocalAudio(data: audioData, filename: filename)
            guard context == attachmentContextID, generation == mediaGeneration, !Task.isCancelled else {
                await attachmentCoordinator.deleteDraftCopy(named: file)
                return ChatSendOutcome(didStart: false)
            }
            let id = "local-\(UUID().uuidString)"
            let timestamp = Date().timeIntervalSince1970
            pendingVoiceDraft = ChatDraftVoiceNote(id: id, file: file, filename: filename, context: context, timestamp: timestamp, transcript: nil, uncertainStart: false)
            var message = ChatMessage(
                role: "user", content: "", timestamp: timestamp, messageId: id,
                attachments: [MessageAttachment(name: filename, path: id, mime: "audio/mp4", size: audioData.count, isImage: false)]
            )
            message.localVoicePhase = .preparing
            messages.append(message)
            if let waitForSession, !(await waitForSession()) {
                setVoicePhase(.failed(String(localized: "Voice note has not been sent. Try again.")), id: id)
                return ChatSendOutcome(didStart: false)
            }
            return await prepareAndSendVoiceNote(modelContext: modelContext, onRunStarted: onRunStarted)
        } catch {
            setUploadAttachmentError(error.localizedDescription)
            return ChatSendOutcome(didStart: false, error: error)
        }
    }

    public func retryVoiceNote(messageID: String, modelContext: ModelContext? = nil) async {
        guard pendingVoiceDraft?.id == messageID, pendingVoiceDraft?.context == attachmentContextID,
              !isSubmittingMessage, !isViewingCachedData, activeStreamID == nil else { return }
        isSendingVoiceNote = true
        defer { finishVoiceNotePreparation() }
        _ = await prepareAndSendVoiceNote(modelContext: modelContext)
    }

    private func finishVoiceNotePreparation() {
        if let note = pendingVoiceDraft, note.context != attachmentContextID {
            setVoicePhase(.failed(String(localized: "This voice note belongs to another profile. Switch back to retry, or remove it.")), id: note.id)
        } else if Task.isCancelled, let note = pendingVoiceDraft {
            let message = String(localized: "Voice note preparation was interrupted. Try again.")
            setVoicePhase(note.uncertainStart ? .uncertain(message) : .failed(message), id: note.id)
        }
        isSendingVoiceNote = false
        drainQueuedSlashMessageIfIdle()
    }

    public func removeVoiceNote(messageID: String) {
        guard !isSendingVoiceNote, let note = pendingVoiceDraft, note.id == messageID else { return }
        pendingVoiceDraft = nil
        messages.removeAll { $0.id == messageID }
        Task { await attachmentCoordinator.deleteDraftCopy(named: note.file) }
    }

    private func setVoicePhase(_ phase: ChatMessage.LocalVoicePhase, id: String) {
        guard let index = messages.firstIndex(where: { $0.id == id }) else { return }
        messages[index].localVoicePhase = phase
    }

    private func prepareAndSendVoiceNote(
        modelContext: ModelContext?, onRunStarted: (@MainActor () -> Void)? = nil
    ) async -> ChatSendOutcome {
        guard var note = pendingVoiceDraft, note.context == attachmentContextID, let sessionID else {
            return ChatSendOutcome(didStart: false)
        }
        let generation = mediaGeneration
        let isCurrent = { self.pendingVoiceDraft?.id == note.id && self.attachmentContextID == note.context && self.mediaGeneration == generation && !Task.isCancelled }
        setUploadAttachmentError(nil)
        sendErrorMessage = nil
        lastError = nil
        setVoicePhase(.preparing, id: note.id)
        do {
            // A transport failure after start may have committed the turn. Refresh before any retry,
            // and fail closed if the server still cannot prove whether it accepted it.
            if note.uncertainStart {
                await loadMessages(modelContext: modelContext, waitsForPendingMessageSend: false)
                guard isCurrent() else { return ChatSendOutcome(didStart: false) }
                setVoicePhase(.uncertain(String(localized: "Couldn't confirm whether the server received this voice note. Refresh before retrying.")), id: note.id)
                return ChatSendOutcome(didStart: false)
            }
            let data = try await attachmentCoordinator.localData(named: note.file)
            guard isCurrent() else { return ChatSendOutcome(didStart: false) }
            if note.transcript == nil {
                let response = try await client.transcribeAudio(data: data, filename: note.filename)
                guard isCurrent() else { return ChatSendOutcome(didStart: false) }
                if let error = response.error, !error.isEmpty { throw VoiceNotePreparationError(error) }
                let text = (response.transcript ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { throw VoiceNotePreparationError(String(localized: "Couldn't transcribe that voice note. Try again.")) }
                note.transcript = text
                pendingVoiceDraft = note
                if let index = messages.firstIndex(where: { $0.id == note.id }) { messages[index].content = text }
            }
            if note.uploadedAttachment == nil {
                guard let attachment = await attachmentCoordinator.uploadStandaloneAttachment(data: data, filename: note.filename) else {
                    throw VoiceNotePreparationError(uploadAttachmentErrorMessage ?? String(localized: "Upload failed."))
                }
                guard isCurrent() else { return ChatSendOutcome(didStart: false) }
                note.uploadedAttachment = MessageAttachment(name: attachment.name, path: attachment.path, mime: attachment.mime, size: attachment.size, isImage: attachment.isImage)
                pendingVoiceDraft = note
            }
            guard isCurrent(), let attachment = note.uploadedAttachment, let transcript = note.transcript else { return ChatSendOutcome(didStart: false) }
            note.uncertainStart = true
            note.timestamp = Date().timeIntervalSince1970
            pendingVoiceDraft = note
            setVoicePhase(.sending, id: note.id)
            let result = await performChatSend(
                sessionID: sessionID, localMessageID: note.id, displayContent: transcript, messageForAPI: transcript,
                attachmentPreparation: ChatAttachmentSendPreparation(
                    attachments: [PendingAttachment(name: attachment.name ?? note.filename, path: attachment.path ?? "", mime: attachment.mime ?? "audio/mp4", size: attachment.size, isImage: attachment.isImage ?? false)],
                    messageAttachments: [attachment]),
                restoresAttachmentsOnFailure: false, voiceTurn: true, modelContext: modelContext, onRunStarted: onRunStarted
            )
            guard pendingVoiceDraft?.id == note.id, attachmentContextID == note.context, mediaGeneration == generation else { return result }
            if result.didStart {
                if let index = messages.firstIndex(where: { $0.id == note.id }) { messages[index].localVoicePhase = nil }
                pendingVoiceDraft = nil
                await attachmentCoordinator.deleteDraftCopy(named: note.file)
            } else {
                // An explicit server refusal is safe to retry. A lost response is ambiguous.
                if let error = result.error as? APIError {
                    switch error {
                    case .http(let status, _): note.uncertainStart = status >= 500 || status == 408
                    case .unauthorized, .invalidServerURL: note.uncertainStart = false
                    case .network, .decoding: note.uncertainStart = true
                    }
                } else { note.uncertainStart = result.error != nil }
                pendingVoiceDraft = note
                let message = sendErrorMessage ?? String(localized: "Voice note was not sent.")
                setVoicePhase(note.uncertainStart ? .uncertain(message) : .failed(message), id: note.id)
            }
            return result
        } catch {
            guard isCurrent() else { return ChatSendOutcome(didStart: false) }
            lastError = error
            setUploadAttachmentError(error.localizedDescription)
            setVoicePhase(.failed(error.localizedDescription), id: note.id)
            return ChatSendOutcome(didStart: false, error: error)
        }
    }

    /// Every chat start, including owner input and retries, observes the queued session configuration first.
    private func startChatAfterToolsets(
        sessionID: String,
        _ start: () async throws -> ChatStartResponse
    ) async throws -> ChatStartResponse {
        let ownership = sendOwnershipGeneration
        while true {
            while let write = toolsetsWriteTask {
                let outcome = await write.value
                try Task.checkCancellation()
                guard ownership == sendOwnershipGeneration, self.sessionID == sessionID else {
                    throw CancellationError()
                }
                guard outcome.saved else {
                    throw lastError ?? APIError.network(underlying: URLError(.unknown))
                }
            }
            guard let uncertainty = unconfirmedToolsetsWriteError else { return try await start() }
            let revision = toolsetsWriteGeneration
            let intended = sessionToolsets
            let detail = try await client.session(id: sessionID, includeMessages: false).session
            try Task.checkCancellation()
            guard ownership == sendOwnershipGeneration, self.sessionID == sessionID else {
                throw CancellationError()
            }
            guard revision == toolsetsWriteGeneration else { continue }
            guard let detail, detail.statesEnabledToolsets else { throw uncertainty }
            let confirmed = SessionToolsets(names: detail.enabledToolsets)
            sessionToolsets = confirmed
            unconfirmedToolsetsWriteError = nil
            composerConfigurationErrorMessage = nil
            // A changed selection is shown before the user can retry the dependent send.
            guard confirmed == intended else { throw uncertainty }
        }
    }

    /// Shared pending-row + `startChat` + rollback core for text, voice notes, and accepted history resends.
    /// Prepared files return to the composer on failure unless the queue or voice-note flow owns them.
    private func performChatSend(
        sessionID: String?,
        localMessageID: String,
        displayContent: String,
        messageForAPI: String,
        attachmentPreparation: ChatAttachmentSendPreparation = .init(attachments: [], messageAttachments: []),
        restoresAttachmentsOnFailure: Bool = true,
        voiceTurn: Bool = false,
        isTalkModeTurn: Bool = false,
        modelContext: ModelContext?,
        waitForSession: (@MainActor () async -> Bool)? = nil,
        sessionAttachments: (@MainActor () -> [PendingAttachment])? = nil,
        appendsUserMessage: Bool = true,
        onRunStarted: (@MainActor () -> Void)? = nil
    ) async -> ChatSendOutcome {
        let messageAttachments = attachmentPreparation.messageAttachments
        let attachmentsToRestoreOnFailure = restoresAttachmentsOnFailure ? attachmentPreparation.attachments : []
        // Single-owner backstop for the shared start pipeline: only one caller may
        // own the optimistic row, the `startChat` request, and `isStartingChat` at a
        // time. Deliberately does not test `isSendingVoiceNote` — the voice pipeline
        // sets that flag before calling in, so it would reject itself. `isStartingChat`
        // is set below without an intervening suspension, so a second caller that
        // reaches here while the first is awaiting its request is rejected here
        // instead of racing the append and the `defer`.
        guard !isStartingChat else {
            restorePendingAttachments(attachmentsToRestoreOnFailure)
            return ChatSendOutcome(didStart: false)
        }
        if isTalkModeTurn { spokenRun = nil }
        let ownership = sendOwnershipGeneration
        let preparesSession = waitForSession != nil
        let deferredUploads = preparesSession && sessionID == nil
        attachmentCoordinator.startupAttachmentCount = preparesSession && !deferredUploads ? messageAttachments.count : 0
        pendingFirstMessageID = preparesSession && appendsUserMessage ? localMessageID : nil
        isStartingChat = true
        isStartingMessageSend = true
        routineReconciliationLoadGenerations.formUnion(activeSessionLoadRequestGenerations)
        transcriptSyncPresentationGeneration &+= 1
        sendErrorMessage = nil
        lastError = nil
        archiveLiveActivityIfNeeded()
        liveAssistantActivity.removeAll()
        reasoningAnchorMessageID = nil
        toolCallAnchorMessageID = nil
        streamCoordinator.prepareForNewResponse()
        responseCompletionNeedsTranscriptRefresh = false
        defer { finishMessageSend() }

        let optimisticMessage = ChatMessage(
            role: "user",
            content: displayContent,
            timestamp: Date().timeIntervalSince1970,
            messageId: localMessageID,
            attachments: messageAttachments.isEmpty ? nil : messageAttachments
        )
        if appendsUserMessage {
            if let index = messages.firstIndex(where: { $0.id == localMessageID }) {
                var adopted = optimisticMessage
                adopted.localVoicePhase = messages[index].localVoicePhase
                messages[index] = adopted
            } else {
                messages.append(optimisticMessage)
            }
        }
        if let sessionID { cacheCurrentMessages(sessionID: sessionID, modelContext: modelContext) }

        // The first row exists while creation/configuration/uploads are unresolved. Only this
        // send owns it; session adoption never invents a stream or another user row.
        // The row shows at once; the request follows an outstanding `/clear` so the clear cannot remove it (TAL-848).
        if let clear = clearConversationTask { _ = await clear.value }
        if preparesSession {
            let sessionReady = await waitForSession?() ?? false
            // The row's reservation ends before either adoption or rollback returns its files.
            attachmentCoordinator.startupAttachmentCount = 0
            guard sessionReady,
                  ownership == sendOwnershipGeneration, !Task.isCancelled else {
                rollbackOptimisticMessage(id: localMessageID)
                restorePendingAttachments(attachmentsToRestoreOnFailure)
                return ChatSendOutcome(didStart: false)
            }
        }
        attachmentCoordinator.startupAttachmentCount = 0
        guard ownership == sendOwnershipGeneration, !Task.isCancelled,
              let sessionID = sessionID ?? self.sessionID else {
            rollbackOptimisticMessage(id: localMessageID)
            restorePendingAttachments(attachmentsToRestoreOnFailure)
            return ChatSendOutcome(didStart: false)
        }
        guard !isViewingCachedData, !isComposerReadOnly else {
            rollbackOptimisticMessage(id: localMessageID)
            restorePendingAttachments(attachmentsToRestoreOnFailure)
            sendErrorMessage = String(localized: "Reconnect to a writable session to send a message.")
            return ChatSendOutcome(didStart: false)
        }
        // Initial imports are staged against the real session while the same row waits.
        let initialFiles = preparesSession
            ? attachmentCoordinator.prepareForSend(sessionAttachments?() ?? [], localMessageID: localMessageID) : nil
        for file in initialFiles?.attachments ?? [] { attachmentCoordinator.removePendingAttachment(id: file.id) }
        let sendAttachments = (deferredUploads ? [] : messageAttachments) + (initialFiles?.messageAttachments ?? [])
        let sendPayloads = (deferredUploads ? [] : attachmentPreparation.apiPayloads ?? []) + (initialFiles?.apiPayloads ?? [])
        let restoredFiles = deferredUploads ? initialFiles?.attachments ?? attachmentsToRestoreOnFailure
            : attachmentsToRestoreOnFailure + (initialFiles?.attachments ?? [])
        if let index = messages.firstIndex(where: { $0.messageId == localMessageID }), !sendAttachments.isEmpty {
            messages[index].attachments = sendAttachments
        }
        cacheCurrentMessages(sessionID: sessionID, modelContext: modelContext)

        do {
            let explicitModelPick = explicitModelPickForChatStart()
            let sentAt = Date()
            let response = try await startChatAfterToolsets(sessionID: sessionID) {
                try await client.startChat(
                    sessionID: sessionID,
                    message: messageForAPI,
                    workspace: currentWorkspace,
                    model: currentModel,
                    modelProvider: requestModelProvider,
                    profile: requestProfileName,
                    explicitModelPick: explicitModelPick,
                    attachments: sendPayloads.isEmpty ? nil : sendPayloads,
                    voiceTurn: voiceTurn,
                    submissionID: ownerAttachment == nil ? nil : UUID().uuidString
                )
            }
            // An owner admitted the input (TAL-1043): its state and inputs replace the shown ones.
            if response.ownerAttachment != nil, ownership == sendOwnershipGeneration {
                applyReadOnlyState(from: response.session)
            }

            guard let streamID = Self.nonEmpty(response.streamId) else {
                guard ownership == sendOwnershipGeneration, !Task.isCancelled else { return ChatSendOutcome(didStart: false) }
                if voiceTurn, response.isVoiceStopped {
                    // A stop phrase starts nothing and is not kept (TAL-2852); Talk mode ends.
                    rollbackOptimisticMessage(id: localMessageID)
                    cacheCurrentMessages(sessionID: sessionID, modelContext: modelContext)
                    return ChatSendOutcome(didStart: false, voiceStopped: true)
                }
                if response.ownerAttachment != nil {
                    // An owner response with no run converges on its transcript.
                    rollbackOptimisticMessage(id: localMessageID)
                    cacheCurrentMessages(sessionID: sessionID, modelContext: modelContext)
                    await loadMessages(modelContext: modelContext, waitsForPendingMessageSend: false)
                    return ChatSendOutcome(didStart: true)
                }
                sendErrorMessage = response.error ?? String(localized: "The server did not return a stream ID.")
                rollbackOptimisticMessage(id: localMessageID)
                cacheCurrentMessages(sessionID: sessionID, modelContext: modelContext)
                restorePendingAttachments(restoredFiles)
                return ChatSendOutcome(didStart: false)
            }

            for file in attachmentPreparation.attachments + (initialFiles?.attachments ?? []) {
                if let name = file.draftFileName { await attachmentCoordinator.deleteDraftCopy(named: name) }
            }
            guard ownership == sendOwnershipGeneration, !Task.isCancelled else { return ChatSendOutcome(didStart: true) }
            pendingActionCoordinator.clearWithdrawal(sessionID: sessionID)
            completeExplicitModelPickForChatStart(explicitModelPick)
            if isTalkModeTurn { spokenRun = (streamID, Self.nonEmpty(response.turnId), false) }
            streamCoordinator.start(
                streamID: streamID,
                armsAggregateForLocalWork: true,
                runStartedAt: response.runStartedAt(sentAt: sentAt)
            )
            onRunStarted?()
            return ChatSendOutcome(didStart: true)
        } catch {
            guard ownership == sendOwnershipGeneration, !Task.isCancelled else { return ChatSendOutcome(didStart: false) }
            if let streamID = (error as? APIError)?.activeStreamID {
                rollbackOptimisticMessage(id: localMessageID)
                cacheCurrentMessages(sessionID: sessionID, modelContext: modelContext)
                restorePendingAttachments(restoredFiles)
                await attachToServerStartedRun(streamID: streamID, modelContext: modelContext)
                // The server kept the earlier run, not this newly submitted text.
                // Report an unaccepted send so ChatView restores the draft while
                // the coordinator reconnects to the existing response.
                return ChatSendOutcome(didStart: false)
            }
            rollbackOptimisticMessage(id: localMessageID)
            cacheCurrentMessages(sessionID: sessionID, modelContext: modelContext)
            restorePendingAttachments(restoredFiles)
            if ownerAttachment != nil {
                // The owner may have taken it anyway: its state shows any input with an unknown outcome, for an explicit
                // Retry or Discard. Nothing resends on its own.
                await reconcileOwnerRefusal(error, modelContext: modelContext)
            }
            lastError = error
            sendErrorMessage = error.localizedDescription
            return ChatSendOutcome(didStart: false, error: error)
        }
    }

    static let ownerAttachmentsUnavailableMessage = String(localized: "File attachments are unavailable through this owner connection.")

    /// A refused owner request: the refusal's owner state replaces the shown one, and an idle chat reloads, so stale
    /// controls disappear and an input with an unknown outcome appears.
    private func reconcileOwnerRefusal(_ error: Error, modelContext: ModelContext?) async {
        if let attachment = (error as? APIError)?.ownerAttachment { ownerAttachment = attachment }
        guard activeStreamID == nil else { return }
        await loadMessages(modelContext: modelContext, waitsForPendingMessageSend: false)
    }

    /// TAL-1043: Cancel, Retry or Discard an owner input, as the server offers it. Retry returns the original text to
    /// the composer for review and never resends it; closing the sheet never cancels anything.
    public func performOwnerAction(_ action: OwnerAdmission.Action, on admission: OwnerAdmission, modelContext: ModelContext? = nil) async {
        guard let sessionID, !isViewingCachedData, ownerActionAdmissionID == nil, admission.actions.contains(action) else { return }
        ownerActionAdmissionID = admission.admissionId
        defer { ownerActionAdmissionID = nil }
        do {
            let response = try await client.ownerAction(sessionID: sessionID, action: action, admission: admission)
            applyReadOnlyState(from: response.session)
            if let draft = response.draft { returnedComposerTexts.append(draft) }
        } catch {
            await reconcileOwnerRefusal(error, modelContext: modelContext)
            lastError = error
            sendErrorMessage = error.localizedDescription
        }
    }

    /// An owner chat orders input during a run itself (TAL-1043); the App neither steers, queues nor interrupts.
    private func submitOwnerInput(_ draft: String) async -> SlashCommandExecutionResult {
        let message = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let sessionID, !message.isEmpty else { return .unsupported(friendlyMessage: String(localized: "Type a message to send.")) }
        guard attachmentCoordinator.pendingAttachments.isEmpty else {
            return .unsupported(friendlyMessage: Self.ownerAttachmentsUnavailableMessage)
        }
        do {
            let response = try await startChatAfterToolsets(sessionID: sessionID) {
                try await client.startChat(
                    sessionID: sessionID,
                    message: message,
                    workspace: nil,
                    model: nil,
                    profile: requestProfileName,
                    submissionID: UUID().uuidString
                )
            }
            applyReadOnlyState(from: response.session)
            // The run can end while the input is on its way; the owner then admits it on a new stream.
            if let streamID = Self.nonEmpty(response.streamId), streamID != activeStreamID {
                await attachToServerStartedRun(streamID: streamID, modelContext: nil)
            }
            return .executed(message: nil)
        } catch {
            await reconcileOwnerRefusal(error, modelContext: nil)
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    /// Follows a run that started outside this view model's own send. The server transcript is reconciled first,
    /// so the SSE tokens attach to the persisted turn instead of creating a second bubble with only the tail.
    private func attachToServerStartedRun(streamID: String, modelContext: ModelContext?) async {
        let ownership = sendOwnershipGeneration
        await loadMessages(modelContext: modelContext, waitsForPendingMessageSend: false)
        guard ownership == sendOwnershipGeneration, !Task.isCancelled else { return }
        _ = restoreActiveStreamSnapshotIfAvailable(streamID: streamID)
        streamingAssistantMessageID = TranscriptTurnClassifier
            .currentTurnAssistantAnchorIDs(in: messages, messageOffset: messagesOffset)
            .first
        streamCoordinator.start(streamID: streamID)
    }

    private func waitForMessageSendToFinish() async {
        guard isStartingMessageSend else { return }

        await withCheckedContinuation { continuation in
            if isStartingMessageSend {
                messageSendWaiters.append(continuation)
            } else {
                continuation.resume()
            }
        }
    }

    private func finishMessageSend() {
        isStartingChat = false
        isStartingMessageSend = false
        pendingFirstMessageID = nil
        attachmentCoordinator.startupAttachmentCount = 0
        let waiters = messageSendWaiters
        messageSendWaiters.removeAll()
        for waiter in waiters {
            waiter.resume()
        }
    }

    private func waitForNewerSessionLoadRequests(after requestGeneration: Int) async {
        guard activeSessionLoadRequestGenerations.contains(where: { $0 > requestGeneration }) else {
            return
        }

        await withCheckedContinuation { continuation in
            if activeSessionLoadRequestGenerations.contains(where: { $0 > requestGeneration }) {
                sessionLoadWaiters.append(SessionLoadWaiter(
                    requestGeneration: requestGeneration,
                    continuation: continuation
                ))
            } else {
                continuation.resume()
            }
        }
    }

    private func finishSessionLoadRequest(_ requestGeneration: Int) {
        activeSessionLoadRequestGenerations.remove(requestGeneration)

        var pending: [SessionLoadWaiter] = []
        var ready: [CheckedContinuation<Void, Never>] = []
        for waiter in sessionLoadWaiters {
            if activeSessionLoadRequestGenerations.contains(where: { $0 > waiter.requestGeneration }) {
                pending.append(waiter)
            } else {
                ready.append(waiter.continuation)
            }
        }
        sessionLoadWaiters = pending
        for continuation in ready {
            continuation.resume()
        }
    }

    public func submitGoal(args rawArgs: String, modelContext: ModelContext? = nil) async -> Bool {
        guard !isViewingCachedData else {
            goalErrorMessage = String(localized: "Reconnect to the server to manage goals.")
            sendErrorMessage = goalErrorMessage
            return false
        }

        let args = rawArgs.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !args.isEmpty else { return false }

        guard let sessionID else {
            goalErrorMessage = String(localized: "The server did not provide a session ID.")
            sendErrorMessage = goalErrorMessage
            return false
        }

        guard activeStreamID == nil else {
            goalErrorMessage = String(localized: "Wait for the current response to finish before changing goals.")
            sendErrorMessage = goalErrorMessage
            return false
        }

        isSubmittingGoal = true
        goalErrorMessage = nil
        sendErrorMessage = nil
        lastError = nil
        defer { isSubmittingGoal = false }

        do {
            let response = try await client.submitGoal(
                sessionID: sessionID,
                args: args,
                workspace: currentWorkspace,
                model: currentModel,
                modelProvider: requestModelProvider,
                profile: requestProfileName
            )

            currentGoal = response.goal

            if response.ok == false || response.action?.lowercased() == "error" {
                goalErrorMessage = response.displayMessage ?? String(localized: "Goal request failed.")
                sendErrorMessage = goalErrorMessage
                return false
            }

            hasActivatedGoalCommand = true

            guard response.kickoffPromptText != nil else {
                if let message = response.displayMessage {
                    showNotice(message)
                }
                return true
            }

            return await attachGoalKickoffStream(
                noticeMessage: response.displayMessage,
                modelContext: modelContext
            )
        } catch {
            lastError = error
            goalErrorMessage = error.localizedDescription
            sendErrorMessage = goalErrorMessage
            return false
        }
    }

    private func attachGoalKickoffStream(noticeMessage: String?, modelContext: ModelContext?) async -> Bool {
        await loadMessages(modelContext: modelContext)

        if let errorMessage {
            goalErrorMessage = errorMessage
            sendErrorMessage = errorMessage
            return false
        }

        guard let streamID = activeStreamID else {
            if let noticeMessage {
                showNotice(noticeMessage)
            }
            return true
        }

        if streamingAssistantMessageID == nil {
            restoreActiveStreamSnapshotIfAvailable(streamID: streamID)
        }
        if streamingAssistantMessageID == nil {
            streamingAssistantMessageID = Self.latestAssistantMessageID(in: messages)
        }
        if let noticeMessage {
            showNotice(noticeMessage)
        }

        streamCoordinator.start(streamID: streamID, armsAggregateForLocalWork: true)
        return true
    }

    private func rollbackOptimisticMessage(id: String) {
        guard pendingVoiceDraft?.id != id else { return }
        messages.removeAll { $0.messageId == id }
        attachmentCoordinator.removeLocalPreviews(messageID: id)
    }

    private func restorePendingAttachments(_ attachments: [PendingAttachment]) {
        attachmentCoordinator.restorePendingAttachments(attachments)
    }

    private func cacheCurrentMessages(sessionID: String, modelContext: ModelContext?) {
        guard let modelContext else { return }

        do {
            try cacheMessagesIfCurrent(messages, sessionID: sessionID, in: modelContext)
        } catch {
            cacheErrorMessage = error.localizedDescription
        }
    }

    /// Whether no server-scoped reset ran since this chat opened (`ServerCacheGeneration`).
    private var ownsCurrentCache: Bool {
        ServerCacheGeneration.current(for: server) == cacheGeneration
            && resourceCacheVersionAtOpen == sessionID.flatMap { sessionListOwner?.resourceCacheVersion(for: $0) }
    }

    /// Keep synchronous offline-cache work out of a drag and its momentum.
    public func handleTranscriptScroll(_ event: ChatScrollPolicy.FollowEvent) {
        switch event {
        case .userScrollBegin:
            isTranscriptScrolling = true
        case .reset:
            // Let the next cache request persist the current snapshot without blocking the intent event.
            isTranscriptScrolling = false
        case .userScrollEnd(_):
            isTranscriptScrolling = false
            guard let pending = deferredTranscriptCache else { return }
            deferredTranscriptCache = nil
            guard pending.sessionID == sessionID else { return }
            do {
                try cacheMessagesIfCurrent(messages, sessionID: pending.sessionID, in: pending.context)
            } catch {
                cacheErrorMessage = error.localizedDescription
            }
        default:
            break
        }
    }

    private func cacheMessagesIfCurrent(_ messages: [ChatMessage], sessionID: String, in modelContext: ModelContext) throws {
        guard self.sessionID == sessionID, ownsCurrentCache else { deferredTranscriptCache = nil; return }
        runStatusCacheContext = modelContext
        if messages.isEmpty { isTranscriptScrolling = false }
        if isTranscriptScrolling {
            // Keep the context, not an array snapshot that would force streaming copy-on-write.
            deferredTranscriptCache = (sessionID, modelContext)
            return
        }
        deferredTranscriptCache = nil
        // Older pages belong to this reader; reopening retains the recent server window.
        let start = recentMessagesOffset.map { max(0, $0 - messagesOffset) } ?? 0
        try CacheStore.cacheMessages(
            Array(messages.dropFirst(start)), serverURL: server, sessionID: sessionID, in: modelContext,
            messagesOffset: recentMessagesOffset, hasOlderMessages: recentHasOlderMessages,
            reactionProfile: reactionProfile
        )
        try CacheStore.cacheRunStatus(streamCoordinator.runStatus, serverURL: server, sessionID: sessionID, in: modelContext)
        // The row may be new: a first load or a new chat's first save follows the owner state and mode it applied.
        try CacheStore.cacheOwnerAttachment(ownerAttachment, serverURL: server, sessionID: sessionID, in: modelContext)
        try CacheStore.cacheExecutionMode(executionMode, serverURL: server, sessionID: sessionID, in: modelContext)
    }

    /// Saves the transcript as it stands, a partial answer included, when the chat leaves the
    /// screen or the app goes to the background (TAL-437), so reopening it or relaunching the app
    /// paints it at once while the server load and replay catch up.
    public func persistTranscript(modelContext: ModelContext) {
        isTranscriptScrolling = false
        deferredTranscriptCache = nil
        // An empty or offline transcript has nothing newer than the cache, and writing an empty
        // one would delete the saved rows.
        guard let sessionID, !messages.isEmpty, !isViewingCachedData else { return }
        flushPendingStreamingContent()
        cacheCurrentMessages(sessionID: sessionID, modelContext: modelContext)
    }

    public func cacheCompletedResponse(modelContext: ModelContext) {
        guard let sessionID else { return }
        cacheCurrentMessages(sessionID: sessionID, modelContext: modelContext)
    }

    func clearTranscript() {
        cancelPendingStreamingScrollTrigger()
        resetPendingStreamingContentBuffers()
        messages = []
        messagesOffset = 0
        recentMessagesOffset = nil
        recentHasOlderMessages = false
        hasOlderMessages = false
        setCompletedToolCallGroups([])
        completedReasoningGroups = []
        archivedAssistantActivity = [:]
        liveAssistantActivity.removeAll()
        dismissNotice()
        streamingAssistantMessageID = nil
        toolCallAnchorMessageID = nil
        reasoningAnchorMessageID = nil
        attachmentCoordinator.removeAllLocalPreviews()
        sendErrorMessage = nil
    }

    private func clearConversationRefusal() -> String? {
        if isViewingCachedData { return String(localized: "Reconnect to the server to clear this conversation.") }
        if activeStreamID != nil { return String(localized: "Stop the reply before clearing.") }
        if sessionID == nil { return String(localized: "The server did not provide a session ID.") }
        return nil
    }

    public func cancelClearConversation() {
        isConfirmingClear = false
    }

    enum ClearConversationOutcome {
        case cleared(title: String?)
        case failed(message: String, error: Error?)
    }

    /// Clears the session on the server (TAL-848): the transcript empties at once, a refusal restores it with the
    /// server's error, and an unknown outcome rereads the server's clear marker to keep or restore it. Never resent.
    /// Not gated on `isConfirmingClear`: the alert resets its binding before the Clear button's task runs.
    public func confirmClearConversation() async {
        isConfirmingClear = false
        if let refusal = clearConversationRefusal() { sendErrorMessage = refusal; return }
        guard let sessionID, clearConversationTask == nil else { return }
        let snapshot = (messages: messages, offset: messagesOffset, recentOffset: recentMessagesOffset,
                        recentHasOlder: recentHasOlderMessages, hasOlder: hasOlderMessages,
                        toolGroups: completedToolCallGroups, reasoningGroups: completedReasoningGroups,
                        activity: archivedAssistantActivity)
        let generationBeforeClear = loadedClearGeneration
        clearTranscript()
        // Reads already in flight carry the rows being cleared; later ones wait for the clear.
        streamCoordinator.invalidateSessionLoads()
        transcriptClearCount &+= 1
        lastError = nil
        let request = Task { await clearConversationOnServer(sessionID, generationBeforeClear: generationBeforeClear) }
        clearConversationTask = request
        let outcome = await request.value
        clearConversationTask = nil
        guard self.sessionID == sessionID else { return }
        switch outcome {
        case .cleared(let title):
            if let title { displayTitle = Self.displayTitle(from: title) }
            // Only rows sent after the clear remain, so this replaces the cleared transcript's cached rows.
            cacheCurrentMessages(sessionID: sessionID, modelContext: runStatusCacheContext)
            await loadMessages(modelContext: runStatusCacheContext)
        case .failed(let message, let error):
            // A message sent while the clear was outstanding stays after the restored history.
            messages = snapshot.messages + messages
            messagesOffset = snapshot.offset
            recentMessagesOffset = snapshot.recentOffset
            recentHasOlderMessages = snapshot.recentHasOlder
            hasOlderMessages = snapshot.hasOlder
            setCompletedToolCallGroups(snapshot.toolGroups)
            completedReasoningGroups = snapshot.reasoningGroups
            archivedAssistantActivity = snapshot.activity
            lastError = error
            sendErrorMessage = message
        }
    }

    private func clearConversationOnServer(_ sessionID: String, generationBeforeClear: String?) async -> ClearConversationOutcome {
        do {
            let response = try await client.clearSession(id: sessionID)
            if response.error == nil, let row = response.session { return .cleared(title: row.title) }
            return .failed(message: response.error ?? String(localized: "The server did not return the cleared session."), error: nil)
        } catch {
            // Network loss, a timeout or a 5xx may have cleared it: the server's clear marker decides.
            if !APIError.isDefinitiveWriteFailure(error),
               let reread = try? await client.session(id: sessionID, includeMessages: false).session,
               let generation = reread.clearGeneration, generation != generationBeforeClear {
                return .cleared(title: reread.title)
            }
            return .failed(message: error.localizedDescription, error: error)
        }
    }

    func executeSlashCommand(_ command: SlashCommand, args: String = "") async -> SlashCommandExecutionResult {
        switch command.handler {
        case .clientSide(let action):
            switch action {
            case .clear:
                if let refusal = clearConversationRefusal() { return .unsupported(friendlyMessage: refusal) }
                isConfirmingClear = true
                return .executed(message: nil)
            case .stop:
                await cancelActiveStream()
                return .executed(message: nil)
            case .new:
                return await createSessionFromSlashCommand()
            case .help:
                return .executed(message: Self.slashCommandHelpText(catalog: agentCommands))
            }
        case .serverSide(let action):
            return await executeServerSideSlashCommand(action, args: args)
        }
    }

    private func executeServerSideSlashCommand(
        _ action: ServerSideAction,
        args: String
    ) async -> SlashCommandExecutionResult {
        if [.queue, .steer, .interrupt].contains(action), let error = attachmentSendReadinessError() {
            return .unsupported(friendlyMessage: error)
        }
        switch action {
        case .model:
            return await switchModelFromSlashCommand(args)
        case .workspace:
            return await switchWorkspaceFromSlashCommand(args)
        case .reasoning:
            return await switchReasoningFromSlashCommand(args)
        case .title:
            return await renameSessionFromSlashCommand(args)
        case .personality:
            return await setPersonalityFromSlashCommand(args)
        case .skills:
            return await searchSkillsFromSlashCommand(args)
        case .branch:
            return await branchSessionFromSlashCommand(args)
        case .undo:
            return await undoLastExchangeFromSlashCommand()
        case .retry:
            return await retryLastTurnFromSlashCommand()
        case .compress:
            return await compressSessionFromSlashCommand(args)
        case .queue:
            return await queueMessageFromSlashCommand(args)
        case .steer:
            return await steerResponseFromSlashCommand(args)
        case .interrupt:
            return await interruptResponseFromSlashCommand(args)
        case .status:
            return .executed(message: statusMessageFromSlashCommand())
        case .btw:
            return await askBtwFromSlashCommand(args)
        case .background:
            return await startBackgroundFromSlashCommand(args)
        case .goal:
            return await submitGoalFromSlashCommand(args)
        }
    }

    /// Runs a catalog command the server marks `exec` (TAL-918), such as `/refine`, and shows the server's output as a
    /// notice; no chat turn starts.
    func executeServerCommand(_ text: String) async -> SlashCommandExecutionResult {
        guard !Task.isCancelled else { return .executed(message: nil) }
        let id = UUID()
        let client = client
        let sessionID = sessionID
        let command = Task { try await client.execCommand(text, sessionID: sessionID).output ?? "" }
        serverCommands[id] = command
        pendingActionCoordinator.startMonitoring()
        defer {
            serverCommands[id] = nil
            if activeStreamID == nil, serverCommands.isEmpty {
                pendingActionCoordinator.stopMonitoring(clearPrompt: true)
            }
        }
        do {
            let result = try await withTaskCancellationHandler {
                try await command.value
            } onCancel: { command.cancel() }
            guard !command.isCancelled else { return .executed(message: nil) }
            showNotice(result)
            return .executed(message: nil)
        } catch {
            guard !command.isCancelled else { return .executed(message: nil) }
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func attachmentSendReadinessError(_ attachments: [PendingAttachment]? = nil) -> String? {
        (attachments ?? attachmentCoordinator.pendingAttachments).allSatisfy(\.isReadyToSend)
            ? nil : String(localized: "Finish uploading or remove failed attachments before sending.")
    }

    public func submitStreamingMessage(
        _ draft: String,
        behavior: StreamingSendBehavior
    ) async -> SlashCommandExecutionResult {
        if ownerAttachment != nil { return await submitOwnerInput(draft) }
        if let error = attachmentSendReadinessError() { return .unsupported(friendlyMessage: error) }
        switch behavior.sending(withFiles: !attachmentCoordinator.pendingAttachments.isEmpty) {
        case .steer:
            return await steerResponseFromSlashCommand(draft)
        case .interrupt:
            return await interruptResponseFromSlashCommand(draft)
        case .queue:
            return await queueMessageFromSlashCommand(draft)
        }
    }

    private func queueMessageFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        let message = args.trimmingCharacters(in: .whitespacesAndNewlines)
        // Staged files make a textless queue valid; `sendMessage` synthesizes
        // the message when the drain replays it.
        guard !message.isEmpty || !attachmentCoordinator.pendingAttachments.isEmpty else {
            return .unsupported(friendlyMessage: String(localized: "Usage: /queue <message>"))
        }

        guard activeStreamID != nil else {
            let sent = await sendMessage(message)
            return sent ? .executed(message: nil) : .unsupported(friendlyMessage: sendErrorMessage ?? String(localized: "Could not send the queued message."))
        }

        // The queued-messages chip shows the queue, so no notice (TAL-630).
        enqueueQueuedSlashMessage(message, attachments: attachmentCoordinator.consumePendingAttachments())
        return .executed(message: nil)
    }

    /// `requeuedAttachments` go with the message if the run cannot take it; by default the composer's pending files do.
    private func steerResponseFromSlashCommand(
        _ args: String,
        requeuedAttachments: [PendingAttachment]? = nil
    ) async -> SlashCommandExecutionResult {
        let message = args.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !message.isEmpty else {
            return .unsupported(friendlyMessage: String(localized: "Usage: /steer <message>"))
        }

        guard let sessionID else {
            return .unsupported(friendlyMessage: String(localized: "The server did not provide a session ID."))
        }

        guard activeStreamID != nil else {
            let sent = await sendMessage(message)
            return sent ? .executed(message: nil) : .unsupported(friendlyMessage: sendErrorMessage ?? String(localized: "Could not send the steering message."))
        }

        let steeringHint = appendSteeringHint(message)
        ownSteers.remember(steeringHint.messageID)
        steerRequestsInFlight.insert(steeringHint.messageID)
        defer { steerRequestsInFlight.remove(steeringHint.messageID) }
        var serverHasSteer = false
        var unconfirmedSteerID: String?
        do {
            let response = try await client.steerChat(
                sessionID: sessionID,
                text: message,
                steerID: steeringHint.messageID
            )
            // TAL-460: sent during a background turn, the message started the user's own turn; follow it.
            if let streamID = response.startedTurn?.streamId {
                removeSteeringHint(id: steeringHint.messageID)
                await attachToServerStartedRun(streamID: streamID, modelContext: nil)
                return .executed(message: nil)
            }
            serverHasSteer = response.accepted == true
        } catch {
            lastError = error
            // TAL-441: the request may have reached the server anyway. A steer it already reported is its own; otherwise
            // the queued copy keeps the steer's ID so a later report drops it instead of sending the message twice.
            serverHasSteer = closedSteerIDs.contains(steeringHint.messageID) || pendingSteerActions[steeringHint.messageID] != nil
            unconfirmedSteerID = steeringHint.messageID
        }

        if serverHasSteer {
            updateSteeringHint(id: steeringHint.messageID, state: .waiting)
            finalizeSteeringPhase(
                assistantMessageID: steeringHint.precedingAssistantMessageID,
                endingAt: steeringHint.timestamp
            )
            return .executed(message: nil)
        }
        removeSteeringHint(id: steeringHint.messageID)
        ownSteers.forget(steeringHint.messageID)
        // TAL-441: the run may still be alive, so the message waits for it rather than stopping it.
        _ = enqueueQueuedSlashMessage(
            message,
            attachments: requeuedAttachments ?? attachmentCoordinator.consumePendingAttachments(),
            steerID: unconfirmedSteerID
        )
        return .executed(message: String(localized: "Couldn't steer, so it's queued."))
    }

    private func interruptResponseFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        let message = args.trimmingCharacters(in: .whitespacesAndNewlines)
        // Same as `/queue`: staged files carry the intent when the text is empty.
        guard !message.isEmpty || !attachmentCoordinator.pendingAttachments.isEmpty else {
            return .unsupported(friendlyMessage: String(localized: "Usage: /interrupt <message>"))
        }

        guard activeStreamID != nil else {
            let sent = await sendMessage(message)
            return sent ? .executed(message: nil) : .unsupported(friendlyMessage: sendErrorMessage ?? String(localized: "Could not send the interrupt message."))
        }

        enqueueQueuedSlashMessage(message, attachments: attachmentCoordinator.consumePendingAttachments(), atFront: true)
        await cancelActiveStream()

        if activeStreamID != nil {
            return .executed(message: String(localized: "Couldn't stop yet, so it's queued."))
        }

        return .executed(message: String(localized: "Interrupted; your message sends next."))
    }

    private func statusMessageFromSlashCommand() -> String {
        let running = activeStreamID == nil ? String(localized: "No") : String(localized: "Yes")
        let queued = queuedSlashMessages.count
        let backgroundTasks = backgroundTasks.filter(\.active).count
        let profile = selectedProfileName ?? currentProfile ?? "default"
        let workspace = currentWorkspace ?? String(localized: "Unknown")
        let model = currentModel ?? String(localized: "Unknown")
        let provider = currentModelProvider ?? providerFromModel(model) ?? String(localized: "Unknown")
        let messageCount = messages.filter { $0.role != "tool" }.count
        let tokens = statusTokenLine()

        return String(localized: """
        Session status:

        - Session ID: \(sessionID ?? "Unknown")
        - Title: \(displayTitle)
        - Model: \(model)
        - Provider: \(provider)
        - Profile: \(profile)
        - Workspace: \(workspace)
        - Agent running: \(running)
        - Queued messages: \(queued)
        - Background tasks: \(backgroundTasks)
        - Messages loaded: \(messageCount)
        - Tokens: \(tokens)
        """)
    }

    private func askBtwFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        let question = args.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !question.isEmpty else {
            return .unsupported(friendlyMessage: String(localized: "Usage: /btw <question>"))
        }

        guard let sessionID else {
            return .unsupported(friendlyMessage: String(localized: "The server did not provide a session ID."))
        }

        guard !isViewingCachedData else {
            return .unsupported(friendlyMessage: String(localized: "Reconnect to the server to ask a side question."))
        }

        guard !isCLISession else {
            return .unsupported(friendlyMessage: String(localized: "/btw is available for WebUI sessions only."))
        }

        guard activeStreamID == nil else {
            return .unsupported(friendlyMessage: String(localized: "Wait for the current response to finish before using /btw."))
        }

        guard activeBtwStreamID == nil else {
            return .unsupported(friendlyMessage: String(localized: "Wait for the current /btw answer to finish first."))
        }

        do {
            let response = try await client.startBtw(sessionID: sessionID, question: question)
            if let error = response.error, !error.isEmpty {
                return .unsupported(friendlyMessage: error)
            }

            guard let streamID = response.streamId, !streamID.isEmpty else {
                return .unsupported(friendlyMessage: String(localized: "The server did not return a /btw stream."))
            }

            startBtwStream(streamID: streamID, question: question)
            return .executed(message: nil)
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func startBackgroundFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        let prompt = args.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else {
            return .unsupported(friendlyMessage: String(localized: "Usage: /background <prompt>"))
        }

        guard let sessionID else {
            return .unsupported(friendlyMessage: String(localized: "The server did not provide a session ID."))
        }

        guard !isViewingCachedData else {
            return .unsupported(friendlyMessage: String(localized: "Reconnect to the server to start a background task."))
        }

        guard !isCLISession else {
            return .unsupported(friendlyMessage: String(localized: "/background is available for WebUI sessions only."))
        }

        do {
            let response = try await client.startBackground(sessionID: sessionID, prompt: prompt)
            if let error = response.error, !error.isEmpty {
                return .unsupported(friendlyMessage: error)
            }

            guard let taskID = response.taskId, !taskID.isEmpty else {
                return .unsupported(friendlyMessage: String(localized: "The server did not return a background task."))
            }

            await refreshBackgroundTasks()
            // The composer's background tasks chip shows it; a notice would say the same twice (TAL-1001).
            return .executed(message: nil)
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func submitGoalFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        let goalArgs = args.trimmingCharacters(in: .whitespacesAndNewlines)
        let didSubmit = await submitGoal(args: goalArgs.isEmpty ? "status" : goalArgs)
        return didSubmit ? .executed(message: nil) : .unsupported(friendlyMessage: goalErrorMessage ?? String(localized: "Could not submit the goal command."))
    }

    private func switchModelFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        let requestedModel = args.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !requestedModel.isEmpty else {
            return .unsupported(friendlyMessage: String(localized: "Usage: /model <id>"))
        }

        guard let sessionID else {
            return .unsupported(friendlyMessage: String(localized: "The server did not provide a session ID."))
        }

        guard canRunConfigurationSlashCommand(String(localized: "change models")) else {
            return .unsupported(friendlyMessage: composerConfigurationErrorMessage ?? String(localized: "Model switching is unavailable."))
        }

        let match = modelOption(matching: requestedModel)

        let applied = await switchSessionModel(id: sessionID, workspace: currentWorkspace,
                                               model: match?.id ?? requestedModel, provider: match?.providerID)
        return applied || modelSwitchConfirmation != nil
            ? .executed(message: nil)
            : .unsupported(friendlyMessage: composerConfigurationErrorMessage ?? String(localized: "Model switching is unavailable."))
    }

    private func switchWorkspaceFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        let requestedWorkspace = args.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !requestedWorkspace.isEmpty else {
            return .unsupported(friendlyMessage: String(localized: "Usage: /workspace <path>"))
        }

        guard let sessionID else {
            return .unsupported(friendlyMessage: String(localized: "The server did not provide a session ID."))
        }

        if let refusal = configurationSlashCommandRefusal(String(localized: "change workspace")) {
            return .unsupported(friendlyMessage: refusal)
        }

        let workspace = workspacePath(matching: requestedWorkspace) ?? requestedWorkspace

        isUpdatingComposerConfiguration = true
        composerConfigurationErrorMessage = nil
        sendErrorMessage = nil
        lastError = nil
        defer { isUpdatingComposerConfiguration = false }

        do {
            let response = try await client.updateSession(
                id: sessionID,
                workspace: workspace,
                model: currentModel,
                modelProvider: currentModelProvider
            )

            currentWorkspace = workspace
            if let session = response.session {
                applyServerWorkspace(session.workspace, name: session.workspaceName, placeLabel: session.placeLabel)
            }
            if let session = response.session, session.model != nil { currentModelOptionID = session.modelOptionID }
            currentModel = response.session?.model ?? currentModel
            currentModelProvider = response.session?.modelProvider ?? currentModelProvider
            workspaceSuggestions = workspaceRoots.compactMap(\.path)
            return .executed(message: nil)
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func switchReasoningFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        let reasoning = args.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !reasoning.isEmpty else {
            return .unsupported(friendlyMessage: String(localized: "Usage: /reasoning show|hide|none|minimal|low|medium|high|xhigh"))
        }

        if Self.reasoningDisplayArgs.contains(reasoning) {
            return await changeReasoningDisplay(reasoning)
        }

        if ownerAttachment != nil {
            return await selectReasoningEffort(reasoning, recordsInteraction: false)
                ? .executed(message: nil)
                : .unsupported(friendlyMessage: composerConfigurationErrorMessage ?? String(localized: "Reasoning changes are unavailable."))
        }

        guard canRunConfigurationSlashCommand(String(localized: "change reasoning")) else {
            return .unsupported(friendlyMessage: composerConfigurationErrorMessage ?? String(localized: "Reasoning changes are unavailable."))
        }

        isUpdatingComposerConfiguration = true
        composerConfigurationErrorMessage = nil
        sendErrorMessage = nil
        lastError = nil
        defer { isUpdatingComposerConfiguration = false }

        do {
            if Self.reasoningEffortArgs.contains(reasoning) {
                let response = try await client.saveReasoningEffort(reasoning, sessionID: sessionID)
                selectedReasoningEffort = response.effectiveEffort ?? reasoning
            } else {
                return .unsupported(friendlyMessage: String(localized: "Unknown reasoning level: \(reasoning)."))
            }
            return .executed(message: nil)
        } catch {
            lastError = error
            composerConfigurationErrorMessage = error.localizedDescription
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func changeReasoningDisplay(_ display: String) async -> SlashCommandExecutionResult {
        guard !isViewingCachedData else {
            return .unsupported(friendlyMessage: String(localized: "Reconnect to the server to change reasoning."))
        }
        let show = display == "show" || display == "on"
        reasoningDisplayGeneration &+= 1
        let generation = reasoningDisplayGeneration
        reasoningDisplayReadFloor = sessionLoadRequestGeneration
        requestedReasoningDisplay = show
        composerConfigurationErrorMessage = nil
        lastError = nil
        let previous = reasoningDisplayWrite
        let profile = currentProfile
        let write = Task { [client] in
            _ = try? await previous?.value
            guard self.ownsCurrentCache, self.currentProfile == profile else { throw CancellationError() }
            let response = try await client.saveReasoningDisplay(display)
            guard self.ownsCurrentCache, self.currentProfile == profile else { throw CancellationError() }
            self.serverShowsReasoning = response.showReasoning ?? show
            return response
        }
        reasoningDisplayWrite = write
        do {
            _ = try await write.value
            guard generation == reasoningDisplayGeneration else { return .executed(message: nil) }
            reasoningDisplayReadFloor = sessionLoadRequestGeneration
            if show { await refreshReasoningHistory(generation: generation) }
            guard generation == reasoningDisplayGeneration else { return .executed(message: nil) }
            requestedReasoningDisplay = nil
            reasoningDisplayWrite = nil
            return .executed(message: nil)
        } catch {
            guard generation == reasoningDisplayGeneration else { return .executed(message: nil) }
            guard ownsCurrentCache, currentProfile == profile else {
                requestedReasoningDisplay = nil
                reasoningDisplayWrite = nil
                return .executed(message: nil)
            }
            if APIError.isDefinitiveWriteFailure(error) {
                requestedReasoningDisplay = nil
            } else if let confirmed = try? await client.reasoning(), let show = confirmed.showReasoning {
                guard generation == reasoningDisplayGeneration else { return .executed(message: nil) }
                serverShowsReasoning = show
                requestedReasoningDisplay = nil
                if show { await refreshReasoningHistory(generation: generation) }
            }
            guard generation == reasoningDisplayGeneration else { return .executed(message: nil) }
            reasoningDisplayReadFloor = sessionLoadRequestGeneration
            reasoningDisplayWrite = nil
            lastError = error
            composerConfigurationErrorMessage = error.localizedDescription
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    /// Refresh the already-loaded prefix too; a tail reload intentionally preserves those reader-owned rows.
    private func refreshReasoningHistory(generation: Int) async {
        let earliest = messagesOffset
        let id = sessionID
        await loadMessages(waitsForPendingMessageSend: false, isRoutineReconciliation: true)
        guard generation == reasoningDisplayGeneration, sessionID == id, let id else { return }
        earlierSceneRows.removeAll()
        var before = recentMessagesOffset ?? messagesOffset
        do {
            while before > earliest {
                let response = try await client.session(id: id, includeMessages: true, messageLimit: Self.messagePageLimit, messageBefore: before)
                guard generation == reasoningDisplayGeneration, sessionID == id,
                      let page = response.session, let offset = page.messagesOffset, offset < before,
                      let rows = page.messages, !rows.isEmpty else { return }
                var refreshed = messages
                for (index, row) in rows.enumerated() {
                    let position = offset + index - messagesOffset
                    if refreshed.indices.contains(position), refreshed[position].id == row.id { refreshed[position] = row }
                }
                if refreshed != messages { messages = refreshed }
                before = offset
            }
        } catch {
            if generation == reasoningDisplayGeneration { lastError = error; composerConfigurationErrorMessage = error.localizedDescription }
        }
    }

    private func renameSessionFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        let title = args.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else {
            return .executed(message: String(localized: "Current title: **\(displayTitle)**\n\nUse `/title <text>` to rename this session."))
        }

        guard let sessionID else {
            return .unsupported(friendlyMessage: String(localized: "The server did not provide a session ID."))
        }

        guard activeStreamID == nil else {
            return .unsupported(friendlyMessage: String(localized: "Wait for the current response to finish before renaming the session."))
        }

        lastError = nil
        sendErrorMessage = nil

        if let sessionListOwner {
            guard ownsCurrentCache else { return .unsupported(friendlyMessage: String(localized: "Reopen this chat before renaming it.")) }
            let renamed = await sessionListOwner.rename(SessionSummary(sessionId: sessionID), to: title)
            guard renamed else { return .unsupported(friendlyMessage: sessionListOwner.actionErrorMessage ?? String(localized: "The server refused this change.")) }
            reconcileResourceTitle()
            return .executed(message: String(localized: "Title set to **\(displayTitle)**."))
        }

        do {
            let response = try await client.renameSession(id: sessionID, title: title)
            if let error = response.error {
                return .unsupported(friendlyMessage: error)
            }
            displayTitle = Self.displayTitle(from: response.session?.title ?? title)
            return .executed(message: String(localized: "Title set to **\(displayTitle)**."))
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func setPersonalityFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        let requestedPersonality = args.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !requestedPersonality.isEmpty else {
            return await personalityListMessage()
        }

        guard let sessionID else {
            return .unsupported(friendlyMessage: String(localized: "The server did not provide a session ID."))
        }

        guard activeStreamID == nil else {
            return .unsupported(friendlyMessage: String(localized: "Wait for the current response to finish before changing personality."))
        }

        let normalized = requestedPersonality.lowercased()
        let name = Self.personalityClearArgs.contains(normalized) ? "" : requestedPersonality

        lastError = nil
        sendErrorMessage = nil

        do {
            let response = try await client.setPersonality(sessionID: sessionID, name: name)
            if let error = response.error {
                return .unsupported(friendlyMessage: error)
            }

            if name.isEmpty || response.personality == nil {
                return .executed(message: String(localized: "Personality cleared."))
            }

            return .executed(message: String(localized: "Personality set to **\(response.personality ?? name)**."))
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func personalityListMessage() async -> SlashCommandExecutionResult {
        do {
            let personalities = (try await client.personalities()).personalities ?? []
            guard !personalities.isEmpty else {
                return .executed(message: String(localized: "No personalities are configured on the server."))
            }

            let list = personalities.compactMap { personality -> String? in
                guard let name = personality.name, !name.isEmpty else { return nil }
                if let description = personality.description, !description.isEmpty {
                    return "- **\(name)** - \(description)"
                }
                return "- **\(name)**"
            }
            .joined(separator: "\n")

            return .executed(message: String(localized: "Available personalities:\n\n\(list)\n\nUse `/personality <name>` or `/personality none`."))
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func searchSkillsFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        do {
            let suggestions = try await skillSuggestionsForSlashCommand()
            if let invocation = SlashSkillFormatter.invocation(from: args, suggestions: suggestions) {
                let sent = await sendMessage(SlashSkillFormatter.messageText(for: invocation))
                if sent {
                    return .executed(message: nil)
                }
                return .unsupported(friendlyMessage: sendErrorMessage ?? String(localized: "Could not send the skill message."))
            }

            return .executed(message: SlashSkillFormatter.message(for: suggestions, query: SlashSkillFormatter.skillQuery(from: args)))
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    func executeSkillShortcutCommand(name: String, args: String) async -> SlashCommandExecutionResult? {
        do {
            let suggestions = try await skillSuggestionsForSlashCommand()
            guard let skill = SlashSkillFormatter.skill(named: name, in: suggestions) else {
                return nil
            }

            let message = args.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !message.isEmpty else {
                return .executed(message: SlashSkillFormatter.detailMessage(for: skill))
            }

            let commandText = "/\(skill.slashName) \(message)"
            let sent = await sendMessage(commandText)
            if sent {
                return .executed(message: nil)
            }
            return .unsupported(friendlyMessage: sendErrorMessage ?? String(localized: "Could not send the skill message."))
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func skillSuggestionsForSlashCommand() async throws -> [SkillSlashSuggestion] {
        try await skillSlashSuggestionsLoadTask().value
        return skillSlashSuggestions
    }

    private func branchSessionFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        guard !isViewingCachedData else {
            return .unsupported(friendlyMessage: String(localized: "Reconnect to the server to fork a conversation."))
        }

        guard canBranch else {
            return .unsupported(friendlyMessage: String(localized: "This conversation can't be forked."))
        }

        guard activeStreamID == nil else {
            return .unsupported(friendlyMessage: String(localized: "Wait for the current response to finish before forking."))
        }

        guard let sessionID else {
            return .unsupported(friendlyMessage: String(localized: "The server did not provide a session ID."))
        }

        let title = args.trimmingCharacters(in: .whitespacesAndNewlines)

        isForkingMessage = true
        messageActionErrorMessage = nil
        lastError = nil
        sendErrorMessage = nil
        defer { isForkingMessage = false }

        do {
            let response = try await client.branchSession(
                id: sessionID,
                title: title.isEmpty ? nil : title
            )

            guard let forkedSessionID = response.sessionId else {
                return .unsupported(
                    friendlyMessage: response.error ?? String(localized: "The server did not return the forked session ID.")
                )
            }

            let forkedResponse = try await client.session(
                id: forkedSessionID,
                includeMessages: false,
                messageLimit: nil
            )

            guard let forkedSessionDetail = forkedResponse.session else {
                return .unsupported(friendlyMessage: String(localized: "The server did not return the forked session."))
            }

            return .openedSession(SessionSummary(from: forkedSessionDetail))
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func createSessionFromSlashCommand() async -> SlashCommandExecutionResult {
        guard !isViewingCachedData else {
            return .unsupported(friendlyMessage: String(localized: "Reconnect to the server to start a new session."))
        }

        guard activeStreamID == nil else {
            return .unsupported(friendlyMessage: String(localized: "Wait for the current response to finish before starting a new session."))
        }

        isUpdatingComposerConfiguration = true
        lastError = nil
        sendErrorMessage = nil
        composerConfigurationErrorMessage = nil
        defer { isUpdatingComposerConfiguration = false }

        do {
            let response = try await client.createSession(
                workspace: currentWorkspace,
                model: currentModel,
                modelProvider: requestModelProvider,
                profile: requestProfileName
            )

            guard let session = response.session else {
                return .unsupported(friendlyMessage: String(localized: "The server did not return the new session."))
            }

            return .openedSession(SessionSummary(from: session))
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    static let compressionPollLimit = 600

    private func compressSessionFromSlashCommand(_ args: String) async -> SlashCommandExecutionResult {
        guard !isViewingCachedData else {
            return .unsupported(friendlyMessage: String(localized: "Reconnect to the server to compress context."))
        }

        guard activeStreamID == nil else {
            return .unsupported(friendlyMessage: String(localized: "Wait for the current response to finish before compressing context."))
        }

        guard let sessionID else {
            return .unsupported(friendlyMessage: String(localized: "The server did not provide a session ID."))
        }

        let focusTopic = args.trimmingCharacters(in: .whitespacesAndNewlines)
        return await followCompressionJob(sessionID: sessionID) { client in
            try await client.startSessionCompression(id: sessionID, focusTopic: focusTopic.isEmpty ? nil : focusTopic)
        }
    }

    /// TAL-1006: a manual job the session reports running (started on another device, or before this view opened)
    /// shows in the chip and is followed to its end here too, without starting another.
    private func followReportedCompressionJob(_ startedAt: Double?) {
        guard startedAt != nil, !isCompressingSession, let sessionID else { return }
        isCompressingSession = true
        Task { [weak self] in
            _ = await self?.followCompressionJob(sessionID: sessionID) { client in
                try await client.sessionCompressionStatus(id: sessionID)
            }
        }
    }

    /// Runs `start` (start or read the job), polls the job to its end, and installs the compressed session.
    private func followCompressionJob(
        sessionID: String,
        start: (APIClient) async throws -> SessionCompressResponse
    ) async -> SlashCommandExecutionResult {
        isCompressingSession = true
        lastError = nil
        sendErrorMessage = nil
        messageActionErrorMessage = nil
        defer {
            isCompressingSession = false
            manualCompressionStartedAt = nil
            streamCoordinator.prepareForNewResponse()
        }

        do {
            var response = try await start(client)
            manualCompressionStartedAt = response.startedAt.map { Date(timeIntervalSince1970: $0) }
            var polls = 0
            while response.status == "running" {
                // As on Web, stop watching after about ten minutes; the job keeps running, and /compress joins it again.
                guard polls < Self.compressionPollLimit else {
                    return .unsupported(friendlyMessage: String(localized: "Compression is still running. Run /compress again to check on it."))
                }
                polls += 1
                try await pollingIntervals.sleep(pollingIntervals.compressionNanoseconds)
                response = try await client.sessionCompressionStatus(id: sessionID)
            }

            if let error = response.error {
                return .unsupported(friendlyMessage: error)
            }

            guard let session = response.session else {
                return .unsupported(friendlyMessage: String(localized: "The server did not return the compressed session."))
            }

            applyReadOnlyState(from: session)
            messages = session.messages ?? []
            updateOlderMessagePagination(from: session, loadedMessageCount: messages.count)
            isViewingCachedData = false
            // The compressed session carries the server's post-compression figures (TAL-299).
            contextWindowSnapshot = ContextWindowSnapshot(session: session)
            if let title = session.title {
                displayTitle = Self.displayTitle(from: title)
            }
            applyServerWorkspace(session.workspace, name: session.workspaceName, placeLabel: session.placeLabel)
            if session.model != nil { currentModelOptionID = session.modelOptionID }
            currentModel = session.model ?? currentModel
            currentModelProvider = session.modelProvider ?? currentModelProvider
            currentProfile = session.profile ?? currentProfile
            setCompletedToolCallGroups(ToolCallGroup.groups(
                messages: messages,
                messageOffset: messagesOffset
            ))
            completedReasoningGroups = []
            liveAssistantActivity.removeAll()
            streamingAssistantMessageID = nil
            toolCallAnchorMessageID = nil
            reasoningAnchorMessageID = nil
            responseCompletionNeedsTranscriptRefresh = false
            attachmentCoordinator.removeAllLocalPreviews()

            let headline = response.summary?.headline?.trimmingCharacters(in: .whitespacesAndNewlines)
            let tokenLine = response.summary?.tokenLine?.trimmingCharacters(in: .whitespacesAndNewlines)
            let focus = response.focusTopic?.trimmingCharacters(in: .whitespacesAndNewlines)
            let details = [headline, tokenLine, focus.map { String(localized: "Focus: \($0)") }]
                .compactMap { value -> String? in
                    guard let value, !value.isEmpty else { return nil }
                    return value
                }
                .joined(separator: "\n")

            if details.isEmpty {
                return .executed(message: String(localized: "Context compressed."))
            }

            return .executed(message: String(localized: "Context compressed.\n\n\(details)"))
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func undoLastExchangeFromSlashCommand() async -> SlashCommandExecutionResult {
        guard !isViewingCachedData else {
            return .unsupported(friendlyMessage: String(localized: "Reconnect to the server to undo messages."))
        }

        guard !isCLISession else {
            return .unsupported(friendlyMessage: String(localized: "Undo is available for WebUI sessions only."))
        }

        guard activeStreamID == nil else {
            return .unsupported(friendlyMessage: String(localized: "Wait for the current response to finish before undoing messages."))
        }

        guard let sessionID else {
            return .unsupported(friendlyMessage: String(localized: "The server did not provide a session ID."))
        }

        lastError = nil
        sendErrorMessage = nil

        do {
            let response = try await client.undoSession(id: sessionID)
            if let error = response.error {
                return .unsupported(friendlyMessage: error)
            }

            await loadMessages()
            if let lastError {
                return .unsupported(friendlyMessage: lastError.localizedDescription)
            }

            // TAL-2071: undo rewinds only the chat, so name the files the undone turns left changed.
            let changedFiles = response.changedFiles ?? []
            guard !changedFiles.isEmpty else { return .executed(message: nil) }
            // A name holding a backtick takes a double-backtick code span (CommonMark).
            let list = changedFiles.map { $0.contains("`") ? "- `` \($0) ``" : "- `\($0)`" }.joined(separator: "\n")
            return .executed(message: String(localized: "The undone turns changed these files:") + "\n\n" + list)
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func retryLastTurnFromSlashCommand() async -> SlashCommandExecutionResult {
        guard !isViewingCachedData else {
            return .unsupported(friendlyMessage: String(localized: "Reconnect to the server to retry messages."))
        }

        guard !isCLISession else {
            return .unsupported(friendlyMessage: String(localized: "Retry is available for WebUI sessions only."))
        }

        guard activeStreamID == nil else {
            return .unsupported(friendlyMessage: String(localized: "Wait for the current response to finish before retrying messages."))
        }

        guard let sessionID else {
            return .unsupported(friendlyMessage: String(localized: "The server did not provide a session ID."))
        }

        isStartingChat = true
        lastError = nil
        sendErrorMessage = nil
        archiveLiveActivityIfNeeded()
        liveAssistantActivity.removeAll()
        reasoningAnchorMessageID = nil
        toolCallAnchorMessageID = nil
        streamCoordinator.prepareForNewResponse()
        responseCompletionNeedsTranscriptRefresh = false
        defer { isStartingChat = false }

        do {
            let retryResponse = try await client.retrySession(id: sessionID)
            if let error = retryResponse.error {
                return .unsupported(friendlyMessage: error)
            }
            streamCoordinator.invalidateSessionLoads()

            let lastUserText = retryResponse.lastUserText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !lastUserText.isEmpty else {
                return .unsupported(friendlyMessage: String(localized: "The server did not return a message to retry."))
            }

            // Post-retry reload is NOT treated as a cold load (issue #168 non-goal): the
            // user already has the transcript in view, so keep the raw msg_limit cap and
            // leave expandRenderable at its default false.
            let sessionResponse = try await client.session(
                id: sessionID,
                includeMessages: true,
                messageLimit: Self.messagePageLimit
            )
            if let session = sessionResponse.session {
                messages = session.messages ?? []
                updateOlderMessagePagination(from: session, loadedMessageCount: messages.count)
                setCompletedToolCallGroups(ToolCallGroup.groups(
                    messages: messages,
                    messageOffset: messagesOffset
                ))
                completedReasoningGroups = []
            } else {
                await loadMessages()
                if let lastError {
                    return .unsupported(friendlyMessage: lastError.localizedDescription)
                }
            }

            archiveLiveActivityIfNeeded()
            liveAssistantActivity.removeAll()
            toolCallAnchorMessageID = nil
            reasoningAnchorMessageID = nil
            attachmentCoordinator.removeAllLocalPreviews()

            let explicitModelPick = explicitModelPickForChatStart()
            let sentAt = Date()
            let chatResponse = try await startChatAfterToolsets(sessionID: sessionID) {
                try await client.startChat(
                    sessionID: sessionID,
                    message: lastUserText,
                    workspace: currentWorkspace,
                    model: currentModel,
                    modelProvider: requestModelProvider,
                    profile: requestProfileName,
                    explicitModelPick: explicitModelPick,
                    // Without a token the resent text is the stored row, which already names its files.
                    attachments: retryResponse.retryToken == nil ? nil : retryResponse.lastUserAttachments,
                    retryToken: retryResponse.retryToken
                )
            }

            guard let streamID = chatResponse.streamId else {
                return .unsupported(friendlyMessage: chatResponse.error ?? String(localized: "The server did not return a stream ID after retrying."))
            }

            completeExplicitModelPickForChatStart(explicitModelPick)
            messages.append(
                ChatMessage(
                    role: "user",
                    content: lastUserText,
                    timestamp: Date().timeIntervalSince1970,
                    messageId: "local-\(UUID().uuidString)"
                )
            )

            streamCoordinator.start(
                streamID: streamID,
                armsAggregateForLocalWork: true,
                runStartedAt: chatResponse.runStartedAt(sentAt: sentAt)
            )
            return .executed(message: nil)
        } catch {
            lastError = error
            return .unsupported(friendlyMessage: error.localizedDescription)
        }
    }

    private func canRunConfigurationSlashCommand(_ actionDescription: String) -> Bool {
        guard let refusal = configurationSlashCommandRefusal(actionDescription) else { return true }
        composerConfigurationErrorMessage = refusal
        return false
    }

    private func configurationSlashCommandRefusal(_ actionDescription: String) -> String? {
        if isViewingCachedData {
            return String(localized: "Reconnect to the server to \(actionDescription).")
        }

        if activeStreamID != nil {
            return String(localized: "Wait for the current response to finish before you \(actionDescription).")
        }

        return nil
    }

    private func modelOption(matching query: String) -> ModelCatalogOption? {
        let normalizedQuery = query.lowercased()
        let options = modelCatalogGroups.flatMap(\.models)

        if let exact = options.first(where: { $0.id.lowercased() == normalizedQuery }) {
            return exact
        }

        return options.first {
            $0.id.lowercased().contains(normalizedQuery) ||
            $0.displayName.lowercased().contains(normalizedQuery)
        }
    }

    private func workspacePath(matching query: String) -> String? {
        let normalizedQuery = query.lowercased()
        let roots = workspaceRoots.compactMap { root -> (path: String, name: String?)? in
            guard let path = root.path, !path.isEmpty else { return nil }
            return (path, root.name)
        }

        if let exact = roots.first(where: { $0.path.lowercased() == normalizedQuery }) {
            return exact.path
        }

        return roots.first {
            $0.path.lowercased().contains(normalizedQuery) ||
            ($0.name?.lowercased().contains(normalizedQuery) == true)
        }?.path
    }

    @discardableResult
    public func appendLocalAssistantMessage(_ text: String) -> String? {
        appendLocalMessage(text, role: "local_assistant", idPrefix: "local-slash")
    }

    /// Every chat notice goes through here (TAL-1001). It replaces the notice shown; the same notice again only
    /// restarts its time.
    public func showNotice(_ text: String, level: SessionNotice.Level = .info) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if currentNotice?.text != trimmed || currentNotice?.level != level {
            currentNotice = ChatNotice(id: UUID(), text: trimmed, level: level)
        }
        noticeDismissTask?.cancel()
        let clock = noticeClock
        noticeDismissTask = Task { [weak self] in
            try? await clock.sleep(for: level.noticeLifetime)
            guard !Task.isCancelled else { return }
            self?.dismissNotice()
        }
    }

    public func dismissNotice() {
        noticeDismissTask?.cancel()
        noticeDismissTask = nil
        currentNotice = nil
    }

    private func appendSteeringHint(
        _ text: String
    ) -> (messageID: String, precedingAssistantMessageID: String?, timestamp: Double) {
        let precedingAssistantMessageID = prepareForSteeringMessage()

        let messageID = "local-steer-\(UUID().uuidString)"
        noteSteerChange(messageID)
        let timestamp = Date().timeIntervalSince1970
        messages.append(ChatMessage(
            role: "user",
            content: text,
            timestamp: timestamp,
            messageId: messageID,
            name: SteeringHintState.sending.rawValue
        ))
        scheduleStreamingScrollTrigger()
        return (messageID, precedingAssistantMessageID, timestamp)
    }

    private func prepareForSteeringMessage() -> String? {
        flushPendingStreamingContent()
        archiveLiveActivityIfNeeded()
        liveAssistantActivity.removeAll()
        pendingReasoningTitles = []
        let precedingAssistantMessageID = streamingAssistantMessageID
        streamingAssistantMessageID = nil
        toolCallAnchorMessageID = nil
        reasoningAnchorMessageID = nil
        return precedingAssistantMessageID
    }

    private func finalizeSteeringPhase(assistantMessageID: String?, endingAt timestamp: Double) {
        guard let assistantMessageID,
              let index = messages.firstIndex(where: { $0.messageId == assistantMessageID }),
              let startedAt = messages[index].timestamp
        else { return }

        messages[index] = messages[index].applyingTurnMetrics(
            duration: max(0, timestamp - startedAt)
        )
    }

    private func updateSteeringHint(id: String, state: SteeringHintState) {
        guard let index = messages.firstIndex(where: { $0.messageId == id }),
              let currentState = messages[index].steeringHintState,
              currentState != .consumed
        else { return }

        noteSteerChange(id)
        messages[index] = Self.steeringHintMessage(messages[index], state: state)
    }

    private func removeSteeringHint(id: String) {
        messages.removeAll { $0.messageId == id && $0.isLocalSteeringHint }
    }

    private func settleAcceptedSteeringHints() {
        for index in messages.indices where messages[index].steeringHintState == .waiting {
            messages[index] = Self.steeringHintMessage(messages[index], state: .consumed)
            if let id = messages[index].messageId { pendingSteerActions.removeValue(forKey: id) }
        }
    }

    @discardableResult
    private func consumeSteeringHint(id: String?, text: String) -> Bool {
        if let id {
            dropQueuedCopy(ofSteer: id)
            closeSteer(id)
            ownSteers.forget(id)
        }
        if let id,
           let index = messages.firstIndex(where: { $0.messageId == id && $0.isLocalSteeringHint }) {
            messages[index] = Self.steeringHintMessage(messages[index], state: .consumed)
            return true
        }
        guard let index = messages.firstIndex(where: {
            $0.isLocalSteeringHint && $0.content == text && $0.steeringHintState == .waiting
        }) else { return false }
        if let rowID = messages[index].messageId { closeSteer(rowID) }
        messages[index] = Self.steeringHintMessage(messages[index], state: .consumed)
        return true
    }

    private func removeUnresolvedSteeringHints() {
        messages.removeAll { message in
            message.steeringHintState == .sending || message.steeringHintState == .waiting
        }
    }

    /// TAL-426: show a pending steer as the server reports it, from any device, once; a closed one never returns.
    private func applyPendingSteer(_ steer: PendingSteer) {
        dropQueuedCopy(ofSteer: steer.steerId)
        guard !closedSteerIDs.contains(steer.steerId) else { return }
        let state: SteeringHintState = steer.state == .pending ? .waiting : .sending
        let index = messages.firstIndex(where: { $0.messageId == steer.steerId })
        // Already taken here: no actions, and the row stays as the Agent saw it.
        if let index, messages[index].steeringHintState == .consumed { return }
        noteSteerChange(steer.steerId)
        pendingSteerActions[steer.steerId] = steer.state == .pending ? steer.actions : PendingSteer.Actions.none
        if let index {
            messages[index] = Self.steeringHintMessage(messages[index], state: state)
            return
        }
        messages.append(ChatMessage(
            role: "user",
            content: steer.text,
            timestamp: steer.submittedAt ?? Date().timeIntervalSince1970,
            messageId: steer.steerId,
            name: state.rawValue,
            talariaActivity: steer.talariaActivity
        ))
        scheduleStreamingScrollTrigger()
    }

    /// TAL-426: after a load the server's `pending_steers` are the pending rows: one per steer, in its order, and none it
    /// no longer holds. A row this device sent or changed after the fetch (a steer POST, a `steer_pending` frame) is newer
    /// than the list and stays as it is. A detail without the list (a CLI session has no Web run to steer) lists none.
    private func applyServerPendingSteers(_ steers: [PendingSteer]?, changedAfter fetch: Int, newerRows: [ChatMessage]) {
        let steers = steers ?? []
        hasAppliedServerPendingSteers = true
        // The reload rebuilt the transcript from rows captured before the fetch; rows changed since come back as they were.
        for row in newerRows where !messages.contains(where: { $0.messageId == row.messageId }) { messages.append(row) }
        let newer = Set(steerChangedAt.filter { $0.value > fetch }.keys).union(steerRequestsInFlight)
        let kept = Set(steers.map(\.steerId)).union(newer)
        var seen = Set<String>()
        messages.removeAll { message in
            guard message.isLocalSteeringHint, message.steeringHintState != .consumed, let id = message.messageId else { return false }
            return !kept.contains(id) || !seen.insert(id).inserted
        }
        for id in pendingSteerActions.keys where !kept.contains(id) { pendingSteerActions.removeValue(forKey: id) }
        for steer in steers where !newer.contains(steer.steerId) { applyPendingSteer(steer) }
    }

    /// The pending rows changed here after a load's fetch: newer than anything that load carries.
    private func pendingSteerRows(changedAfter fetch: Int) -> [ChatMessage] {
        messages.filter { message in
            guard message.isLocalSteeringHint, message.steeringHintState != .consumed, let id = message.messageId else { return false }
            return (steerChangedAt[id] ?? 0) > fetch
        }
    }

    private func noteSteerChange(_ id: String) {
        steerChangeCount += 1
        steerChangedAt[id] = steerChangeCount
    }

    /// A snapshot merge never brings back a closed steer or shows one twice; once a load applied `pending_steers`, the
    /// pending rows are the ones already shown (its list, its events, this device's request in flight).
    private func withoutRestoredPendingSteers(_ merged: [ChatMessage], shownBefore: [ChatMessage]) -> [ChatMessage] {
        let shown = Set(shownBefore.filter(\.isLocalSteeringHint).compactMap(\.messageId))
        var seen = Set<String>()
        return merged.filter { message in
            guard message.isLocalSteeringHint, message.steeringHintState != .consumed, let id = message.messageId else { return true }
            return !closedSteerIDs.contains(id) && (!hasAppliedServerPendingSteers || shown.contains(id)) && seen.insert(id).inserted
        }
    }

    /// The steer is taken or withdrawn: its actions go, and nothing brings its pending row back.
    private func closeSteer(_ id: String) {
        closedSteerIDs.insert(id)
        pendingSteerActions.removeValue(forKey: id)
    }

    private func applyWithdrawnSteer(_ event: SteerWithdrawnEvent) {
        guard let id = event.steerId else { return }
        let wasQueued = dropQueuedCopy(ofSteer: id)
        closeSteer(id)
        // Never taken: whatever state the row reached, it is not a steer the Agent saw.
        messages.removeAll { $0.messageId == id && $0.isLocalSteeringHint }
        if ownSteers.forget(id) || wasQueued, event.reason == .stopped { returnedComposerTexts.append(event.text) }
    }

    /// The view took the returned text into its composer.
    public func takeReturnedComposerTexts() -> [String] {
        defer { returnedComposerTexts = [] }
        return returnedComposerTexts
    }

    /// TAL-426 Edit and Cancel: take a pending steer back. Edit puts its text in the composer; a steer the Agent already
    /// took says so and stays where it is.
    public func withdrawPendingSteer(id: String, reason: PendingSteerWithdrawReason) async {
        guard let sessionID, steerActionsInFlight.insert(id).inserted else { return }
        defer { steerActionsInFlight.remove(id) }
        do {
            let response = try await client.withdrawSteer(sessionID: sessionID, steerID: id, reason: reason)
            guard response.withdrawn else {
                showNotice(String(localized: "The Agent already took this message."), level: .warn)
                return
            }
            let shownText = messages.first { $0.messageId == id && $0.isLocalSteeringHint }?.content
            applyWithdrawnSteer(SteerWithdrawnEvent(steerId: id, reason: reason == .edit ? .edit : .cancel, text: ""))
            if reason == .edit, let text = response.text ?? shownText { returnedComposerTexts.append(text) }
        } catch {
            lastError = error
            sendErrorMessage = error.localizedDescription
        }
    }

    /// TAL-426 Send now: deliver a pending steer at once; with nothing running to take it, it stays pending.
    public func sendPendingSteerNow(id: String) async {
        guard let sessionID, steerActionsInFlight.insert(id).inserted else { return }
        defer { steerActionsInFlight.remove(id) }
        do {
            let response = try await client.sendSteerNow(sessionID: sessionID, steerID: id)
            switch response.outcome {
            case .delivered: break
            case .nextStep: showNotice(String(localized: "The agent takes it at its next step."))
            case .notRunning: showNotice(String(localized: "Nothing is running to take it now; it stays pending."))
            case .taken: showNotice(String(localized: "This steering message can no longer be changed."))
            case .failed, .other: showNotice(String(localized: "Couldn't send it now; it stays pending."))
            case nil:
                // Older servers only send redirected; remove this fallback with that field.
                if !response.redirected { showNotice(String(localized: "Not delivered yet; it stays pending.")) }
            }
        } catch {
            lastError = error
            sendErrorMessage = error.localizedDescription
        }
    }

    nonisolated private static func steeringHintMessage(
        _ message: ChatMessage,
        state: SteeringHintState
    ) -> ChatMessage {
        var hint = message
        hint.name = state.rawValue
        return hint
    }

    private func appendLocalMessage(_ text: String, role: String, idPrefix: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let messageID = "\(idPrefix)-\(UUID().uuidString)"
        messages.append(
            ChatMessage(
                role: role,
                content: trimmed,
                timestamp: Date().timeIntervalSince1970,
                messageId: messageID
            )
        )
        scheduleStreamingScrollTrigger()
        return messageID
    }

    private func updateLocalMessage(id: String, content: String) {
        guard let index = messages.firstIndex(where: { $0.messageId == id }) else { return }
        let existing = messages[index]
        var updated = existing
        updated.content = content
        messages[index] = updated
        scheduleStreamingScrollTrigger()
    }

    public func setSendErrorMessage(_ message: String?) {
        sendErrorMessage = message
    }

    public func clearComposerErrors(modelPreferences: SettingsModelPickerViewModel? = nil) {
        if sendErrorMessage != nil { sendErrorMessage = nil }
        if composerConfigurationErrorMessage != nil { composerConfigurationErrorMessage = nil }
        modelPreferences?.clearPreferenceError()
    }

    public func forkFromMessage(_ context: MessageActionContext, modelContext: ModelContext? = nil) async -> SessionSummary? {
        guard !isViewingCachedData else {
            messageActionErrorMessage = String(localized: "Reconnect to the server to fork a conversation.")
            return nil
        }

        guard canBranch else {
            messageActionErrorMessage = String(localized: "This conversation can't be forked.")
            return nil
        }

        guard activeStreamID == nil else {
            messageActionErrorMessage = String(localized: "Wait for the current response to finish before forking.")
            return nil
        }

        guard let sessionID else {
            messageActionErrorMessage = String(localized: "The server did not provide a session ID.")
            return nil
        }

        isForkingMessage = true
        messageActionErrorMessage = nil
        lastError = nil
        defer { isForkingMessage = false }

        do {
            let response = try await client.branchSession(
                id: sessionID,
                keepCount: context.keepCountThroughMessage
            )

            guard let forkedSessionID = response.sessionId else {
                messageActionErrorMessage = response.error ?? String(localized: "The server did not return the forked session ID.")
                return nil
            }

            let forkedResponse = try await client.session(
                id: forkedSessionID,
                includeMessages: false,
                messageLimit: nil
            )

            guard let forkedSessionDetail = forkedResponse.session else {
                messageActionErrorMessage = String(localized: "The server did not return the forked session.")
                return nil
            }

            let forkedSession = SessionSummary(from: forkedSessionDetail)
            if let modelContext, ownsCurrentCache {
                do {
                    try CacheStore.cacheSession(forkedSession, serverURL: server, in: modelContext)
                } catch {
                    cacheErrorMessage = error.localizedDescription
                }
            }
            return forkedSession
        } catch {
            lastError = error
            messageActionErrorMessage = error.localizedDescription
            return nil
        }
    }

    /// Edit a user message: truncate to just before the selected message, then send the edited text.
    public func editMessage(
        _ context: MessageActionContext,
        newText: String,
        confirmToken: String? = nil,
        modelContext: ModelContext? = nil
    ) async -> Bool {
        guard context.role == .user else {
            messageActionErrorMessage = String(localized: "Only user messages can be edited.")
            return false
        }

        guard !isViewingCachedData else {
            messageActionErrorMessage = String(localized: "Reconnect to the server to edit a message.")
            return false
        }

        guard !isSessionReadOnly else {
            messageActionErrorMessage = String(localized: "This session is view-only and can't be edited.")
            return false
        }

        guard activeStreamID == nil else {
            messageActionErrorMessage = String(localized: "Wait for the current response to finish before editing.")
            return false
        }

        guard let sessionID else {
            messageActionErrorMessage = String(localized: "The server did not provide a session ID.")
            return false
        }

        let editedText = newText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !editedText.isEmpty else {
            messageActionErrorMessage = String(localized: "The edited message cannot be empty.")
            return false
        }

        guard !isSubmittingMessage else { return false }
        let ownership = sendOwnershipGeneration
        isEditingMessage = true
        messageActionErrorMessage = nil
        lastError = nil
        defer { isEditingMessage = false }

        do {
            // Truncate to remove the selected user message and everything after it
            guard let cut = try await truncateForResend(
                context,
                action: .edit(newText: editedText),
                sessionID: sessionID,
                confirmToken: confirmToken,
                modelContext: modelContext
            ) else { return false }

            guard ownership == sendOwnershipGeneration, !Task.isCancelled else { return false }
            if let dropped = cut.droppedAttachmentCount, dropped > 0 {
                showNotice(String(localized: "Attachments no longer available: \(dropped)"), level: .warn)
            }
            // TAL-2066: the message's files go back in the composer beside the edited text; Send sends both.
            let files = (cut.lastUserAttachments ?? []).compactMap(PendingAttachment.init(serverAttachment:))
            if !files.isEmpty {
                attachmentCoordinator.restoreServerAttachments(files)
                returnedComposerTexts.append(editedText)
                return true
            }
            let outcome = await performChatSend(
                sessionID: sessionID,
                localMessageID: "local-\(UUID().uuidString)",
                displayContent: editedText,
                messageForAPI: editedText,
                modelContext: modelContext,
                appendsUserMessage: true
            )
            guard ownership == sendOwnershipGeneration, !Task.isCancelled else { return outcome.didStart }
            if !outcome.didStart {
                messageActionErrorMessage = sendErrorMessage
                returnedComposerTexts.append(editedText)
            }
            return outcome.didStart
        } catch {
            guard ownership == sendOwnershipGeneration, !Task.isCancelled else { return false }
            lastError = error
            messageActionErrorMessage = error.localizedDescription
            return false
        }
    }

    public func regenerateAssistantResponse(
        _ context: MessageActionContext,
        confirmToken: String? = nil,
        modelContext: ModelContext? = nil
    ) async -> Bool {
        guard context.role == .assistant else {
            messageActionErrorMessage = String(localized: "Only assistant messages can be regenerated.")
            return false
        }

        guard !isViewingCachedData else {
            messageActionErrorMessage = String(localized: "Reconnect to the server to regenerate a response.")
            return false
        }

        guard !isSessionReadOnly else {
            messageActionErrorMessage = String(localized: "This session is view-only and can't be regenerated.")
            return false
        }

        guard activeStreamID == nil else {
            messageActionErrorMessage = String(localized: "Wait for the current response to finish before regenerating.")
            return false
        }

        guard let sessionID else {
            messageActionErrorMessage = String(localized: "The server did not provide a session ID.")
            return false
        }

        guard let userText = Self.precedingUserMessageText(in: messages, beforeVisibleIndex: context.visibleIndex) else {
            messageActionErrorMessage = String(localized: "Load older messages before regenerating this response.")
            return false
        }

        guard !isSubmittingMessage else { return false }
        let ownership = sendOwnershipGeneration
        isRegeneratingMessage = true
        messageActionErrorMessage = nil
        lastError = nil
        stopListening()
        defer { isRegeneratingMessage = false }

        do {
            guard try await truncateForResend(
                context,
                action: .regenerate,
                sessionID: sessionID,
                confirmToken: confirmToken,
                modelContext: modelContext
            ) != nil else { return false }

            guard ownership == sendOwnershipGeneration, !Task.isCancelled else { return false }
            let outcome = await performChatSend(
                sessionID: sessionID,
                localMessageID: "local-\(UUID().uuidString)",
                displayContent: userText,
                messageForAPI: userText,
                modelContext: modelContext,
                appendsUserMessage: false
            )
            guard ownership == sendOwnershipGeneration, !Task.isCancelled else { return outcome.didStart }
            if !outcome.didStart {
                messageActionErrorMessage = sendErrorMessage
            }
            return outcome.didStart
        } catch {
            guard ownership == sendOwnershipGeneration, !Task.isCancelled else { return false }
            lastError = error
            messageActionErrorMessage = error.localizedDescription
            return false
        }
    }

    /// Resends a held edit or regenerate with its confirmation token (TAL-929).
    public func confirmDeepTruncate(
        _ confirmation: DeepTruncateConfirmation,
        modelContext: ModelContext? = nil
    ) async -> Bool {
        deepTruncateConfirmation = nil
        switch confirmation.action {
        case let .edit(newText):
            return await editMessage(
                confirmation.context,
                newText: newText,
                confirmToken: confirmation.confirmToken,
                modelContext: modelContext
            )
        case .regenerate:
            return await regenerateAssistantResponse(
                confirmation.context,
                confirmToken: confirmation.confirmToken,
                modelContext: modelContext
            )
        }
    }

    public func cancelDeepTruncate() {
        deepTruncateConfirmation = nil
    }

    /// Cuts the transcript at the action's message and adopts the kept session. Returns nil with the transcript
    /// unchanged when the server holds a cut of more than one user turn for confirmation (TAL-929).
    private func truncateForResend(
        _ context: MessageActionContext,
        action: DeepTruncateConfirmation.Action,
        sessionID: String,
        confirmToken: String?,
        modelContext: ModelContext?
    ) async throws -> SessionTruncateResponse? {
        // Old-server fallback (TAL-929): a server without `confirms_deep_truncate` cuts at once, so this device asks
        // first with its own count of the later messages, as it did before. Delete once servers ship the field.
        if !serverConfirmsDeepTruncate, confirmToken == nil {
            let later = messages.dropFirst(context.visibleIndex + 1).filter { $0.role == "user" || $0.role == "assistant" }
            if !later.isEmpty {
                deepTruncateConfirmation = DeepTruncateConfirmation(
                    context: context,
                    action: action,
                    discardMessages: later.count,
                    confirmToken: ""
                )
                return nil
            }
        }

        let ownership = sendOwnershipGeneration
        let truncateResponse = try await client.truncateSession(
            id: sessionID,
            keepCount: context.fullHistoryIndex,
            confirmToken: confirmToken
        )
        guard ownership == sendOwnershipGeneration, !Task.isCancelled else { return nil }
        if truncateResponse.confirmRequired == true {
            deepTruncateConfirmation = DeepTruncateConfirmation(
                context: context,
                action: action,
                discardMessages: truncateResponse.discardMessages ?? 0,
                confirmToken: truncateResponse.confirmToken ?? ""
            )
            return nil
        }

        streamCoordinator.invalidateSessionLoads()
        if let session = truncateResponse.session {
            messages = session.messages ?? []
            updateOlderMessagePagination(from: session, loadedMessageCount: messages.count)
            setCompletedToolCallGroups(ToolCallGroup.groups(
                messages: messages,
                messageOffset: messagesOffset
            ))
            completedReasoningGroups = []
            liveAssistantActivity.removeAll()
            toolCallAnchorMessageID = nil
            reasoningAnchorMessageID = nil

            if let modelContext {
                do {
                    try cacheMessagesIfCurrent(messages, sessionID: sessionID, in: modelContext)
                } catch {
                    cacheErrorMessage = error.localizedDescription
                }
            }
        }
        return truncateResponse
    }

    @discardableResult
    public func cancelActiveStream() async -> Bool {
        guard activeStreamID != nil else { return false }

        isCancellingStream = true
        sendErrorMessage = nil
        lastError = nil
        defer { isCancellingStream = false }

        do {
            guard let response = try await streamCoordinator.cancelActiveStream() else { return false }
            if response.ok == false {
                sendErrorMessage = response.error ?? String(localized: "The server could not stop the current response.")
                return false
            }

            // TAL-426: the stream stops reading here, so the Stop's answer is what returns this device's steers.
            for steer in response.withdrawnSteers ?? [] { applyWithdrawnSteer(steer) }
            removeUnresolvedSteeringHints()
            // The server settled the turn before answering; its scene, not the stopped live view, is what stays.
            await loadMessages()
            return true
        } catch {
            lastError = error
            sendErrorMessage = error.localizedDescription
            return false
        }
    }

    public func clearMessageActionError() {
        messageActionErrorMessage = nil
    }

    public func toggleListening(to context: MessageActionContext) {
        guard context.role == .assistant else { return }

        guard let listenText = context.listenText else {
            messageActionErrorMessage = String(localized: "There is no assistant text to listen to.")
            return
        }

        // Tapping the message that is already listening — fetching server audio or
        // playing on either engine — toggles it off. Matching on `listeningMessageID`
        // alone (not `isSpeaking`) also debounces rapid double-taps: the second tap
        // stops cleanly instead of firing a second `/api/tts` call into the server's
        // ~2 s rate limit or stacking audio (#15).
        if listeningMessageID == context.messageID {
            stopListening()
            return
        }

        stopListening()
        // The audio session is NOT activated here: `/api/tts` can be slow or
        // unreachable, and activating the non-mixable playback session before the
        // fetch would silence other audio while Talaria has nothing to play (review
        // on #35). Activation happens only once audio is in hand, in
        // `startListenAudioPlayback`.
        listeningMessageID = context.messageID
        beginListenPlaybackPreparation(for: context)

        // Speak the server's read-aloud script (TAL-906) on whichever engine plays it.
        // Prefer the server's neural TTS; on any failure (offline, 4xx/5xx, rate
        // limit, undecodable audio, a player that won't start) fall back silently to
        // the on-device voice — no error alert (#15). Both play through the same
        // player, so the playback bar and Lock Screen controls cover either (TAL-1619).
        let requestID = UUID()
        activeListenRequestID = requestID
        listenPreparationTask = Task { [weak self, client, renderOnDeviceSpeech] in
            guard !Task.isCancelled else {
                // Stopped before the fetch began (e.g. a rapid second tap): skip
                // the request entirely instead of issuing one whose response
                // would be dropped anyway.
                return
            }
            let (spokenText, audioData) = await client.readAloudAudio(listenText)

            guard let self, !Task.isCancelled, self.activeListenRequestID == requestID else {
                // Stopped or superseded while the fetch was in flight — the user no
                // longer wants this audio; never start playback from a stale response.
                return
            }

            guard !spokenText.isEmpty else {
                self.finishListening()
                self.messageActionErrorMessage = String(localized: "There is no assistant text to listen to.")
                return
            }
            if let audioData, self.startListenAudioPlayback(audioData) {
                return
            }
            let deviceAudio = try? await renderOnDeviceSpeech(spokenText)
            guard !Task.isCancelled, self.activeListenRequestID == requestID else { return }
            if let deviceAudio, self.startListenAudioPlayback(deviceAudio) {
                return
            }
            self.finishListening()
        }
    }

    public func stopListening() {
        // Cancel any in-flight server-TTS fetch so a late response can't start
        // audio after the user asked to stop (or switched messages).
        listenPreparationTask?.cancel()
        listenPreparationTask = nil
        activeListenRequestID = nil

        // `AVAudioPlayer.stop()` does not fire the finish delegate, so no stale
        // callback follows; state is torn down synchronously in `finishListening()`.
        listenAudioPlayer?.stop()
        finishListening()
    }

    public func toggleListenPlaybackPlayPause() {
        switch listenPlaybackPhase {
        case .playing:
            pauseListenPlayback()
        case .paused:
            resumeListenPlayback()
        case .idle, .loading:
            break
        }
    }

    public func setListenPlaybackSpeed(_ speed: ListenPlaybackSpeed) {
        guard listenPlaybackSpeed != speed else { return }
        listenPlaybackSpeed = speed
        userDefaults.set(speed.rawValue, forKey: ListenPlaybackSpeed.storageKey)
        listenAudioPlayer?.rate = Float(speed.rawValue)
        updateListenNowPlaying()
        // iOS reads Now Playing's state from the audio itself, and a rate change mid-play
        // makes it report Stopped moments later while speech carries on, so the Lock Screen
        // would show a paused reply whose play button does nothing. Send Now Playing again
        // once that settles, for this player only.
        listenNowPlayingRefreshTask?.cancel()
        guard let playerID = activeListenPlayerID else { return }
        let clock = listenClock
        listenNowPlayingRefreshTask = Task { @MainActor [weak self] in
            guard (try? await clock.sleep(for: .seconds(1))) != nil,
                  let self, self.activeListenPlayerID == playerID else { return }
            self.updateListenNowPlaying()
        }
    }

    public func scrubListenPlayback(to time: TimeInterval) {
        listenPlaybackScrubTime = boundedListenPlaybackTime(time)
    }

    public func setListenPlaybackScrubbing(_ scrubbing: Bool) {
        if scrubbing {
            listenPlaybackScrubTime = listenPlaybackElapsedTime
        } else if let target = listenPlaybackScrubTime {
            seekListenPlayback(to: target)
            listenPlaybackScrubTime = nil
        }
    }

    public func refreshListenPlaybackProgressAfterSceneActivation() {
        guard listenPlaybackPhase == .playing || listenPlaybackPhase == .paused else { return }

        updateListenPlaybackProgressFromPlayer()
        if listenPlaybackPhase == .playing {
            startListenPlaybackTicker()
        }
    }

    private func suspendMediaPreparation() {
        // Once start is in flight its outcome must be reconciled, never treated as a cancelled send.
        guard !isStartingMessageSend else { return }
        mediaGeneration += 1
        attachmentCoordinator.suspendPendingUploads()
        if let note = pendingVoiceDraft {
            setVoicePhase(.failed(String(localized: "Preparation paused. Try again to send this voice note.")), id: note.id)
        }
    }

    public func suspendStreamForBackground() {
        suspendMediaPreparation()
        suspendActiveStreamConnection()
    }

    public func suspendStreamForNavigation() {
        _ = takeInitialTranscriptPrefetch(adopting: false)
        sendOwnershipGeneration &+= 1
        pendingReactions.removeAll()
        cancelModelSwitch()
        suspendMediaPreparation()
        suspendActiveStreamConnection()
    }

    public func cleanupPollingTasks() {
        for command in serverCommands.values { command.cancel() }
        serverCommands.removeAll()
        stopBackgroundPolling(clearTrackedPrompts: true)
        pendingActionCoordinator.stopMonitoring(clearPrompt: true)
        pendingActionCoordinator.resetConnectionOperation()
    }

    private func suspendActiveStreamConnection() {
        streamCoordinator.suspendActiveStreamConnection()
    }

    public func reconnectStreamIfNeeded(modelContext: ModelContext? = nil) async {
        await streamCoordinator.reconnectIfNeeded(modelContext: modelContext)
    }

    /// Brings an open chat current with the server (TAL-434): an idle chat reloads, which also
    /// adopts a run started elsewhere; a suspended run reconnects; a run this chat is already
    /// streaming is left alone. The reload joins one already in flight (TAL-184).
    public func syncWithServer(modelContext: ModelContext? = nil) async {
        await syncWithServer(modelContext: modelContext, joinsLoadInFlight: true)
    }

    private func syncWithServer(
        modelContext: ModelContext?,
        joinsLoadInFlight: Bool,
        isRoutineReconciliation: Bool = false
    ) async {
        // The implicit New Chat root has no transcript to reconcile until its first send.
        guard hasSession else { return }
        if activeStreamID == nil {
            if joinsLoadInFlight {
                await refreshSession(modelContext: modelContext)
            } else {
                await loadMessages(modelContext: modelContext, isRoutineReconciliation: isRoutineReconciliation)
            }
        }
        // A joined load outlives a caller that was cancelled (its chat closed or its scene went
        // inactive); that caller leaves the stream as its cleanup left it.
        guard !Task.isCancelled else { return }
        await reconnectStreamIfNeeded(modelContext: modelContext)
    }

    /// Loads the session for a refresh that needs nothing newer than a load already in flight
    /// (opening, pull-to-refresh, foreground return, offline recovery), joining that load instead
    /// of sending an equivalent request alongside it (TAL-184).
    public func refreshSession(modelContext: ModelContext? = nil, isUserRefresh: Bool = false) async {
        if let joinableSessionLoad {
            await joinableSessionLoad.value
            return
        }
        let load = Task { await loadMessages(modelContext: modelContext, isUserRefresh: isUserRefresh) }
        joinableSessionLoad = load
        await load.value
        joinableSessionLoad = nil
    }

    /// Recovers a chat that fell back to its cached transcript once its server answers again
    /// (TAL-184): every `interval` it retries the session load, skipping a tick while another
    /// load is in flight. A successful retry refreshes background work and composer settings.
    /// Runs until cancelled, so the caller scopes it to an active
    /// scene and the visible chat. `afterAttempt` reports each attempt's error.
    public func recoverWhenServerReturns(
        modelContext: ModelContext? = nil,
        every interval: Duration = .seconds(30),
        sleep: (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        afterAttempt: () -> Void = {}
    ) async {
        while !Task.isCancelled, (try? await sleep(interval)) != nil {
            guard isViewingCachedData, activeSessionLoadRequestGenerations.isEmpty else { continue }
            await syncWithServer(modelContext: modelContext)
            afterAttempt()
            // A chat closed meanwhile has stopped its polling; leave it stopped.
            if !isViewingCachedData, !Task.isCancelled {
                let recovered = lastError == nil
                await refreshBackgroundTasks()
                if recovered, !isViewingCachedData, !Task.isCancelled {
                    await loadComposerConfiguration()
                }
            }
        }
    }

    /// Rereads the detail after each delay the server sets, until a detail clears it. Runs until cancelled, so the caller
    /// scopes it to an active scene and the visible chat.
    public func followServerRefresh(
        modelContext: ModelContext? = nil,
        sleep: (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) async {
        while !Task.isCancelled, let after = serverRefreshAfter, (try? await sleep(.seconds(after))) != nil, !Task.isCancelled {
            await syncWithServer(modelContext: modelContext, joinsLoadInFlight: false, isRoutineReconciliation: true)
        }
    }

    /// Syncs when a change the server announced concerns this chat. The change may postdate a
    /// load in flight, so this always reads afresh.
    public func handleSessionsChange(_ change: SessionsChange, modelContext: ModelContext? = nil) async {
        guard let sessionID, SessionsChangeTrigger.session(sessionID).matches(change) else { return }
        // Routine announcements also arrive after local completion; reconnect resyncs still show freshness.
        let isRoutineReconciliation: Bool
        let mayChangeReactions: Bool
        let ownerChanged: Bool
        let refreshActiveCache: Bool
        switch change {
        case .changed(let reason, _, let source):
            isRoutineReconciliation = true
            ownerChanged = reason == "owner_changed"
            mayChangeReactions = reason == "session-updated" || ownerChanged
            refreshActiveCache = reason == "session-updated"
                && (source == "prompt_cache" || source == "prompt_cache_expired" || source == "native_owner")
        case .resync:
            isRoutineReconciliation = false
            mayChangeReactions = true
            ownerChanged = false
            refreshActiveCache = true
        }
        if activeStreamID != nil, ownerChanged || (ownerAttachment?.isAttached == true && mayChangeReactions
            && messages.contains(where: { $0.reactionView != nil })) {
            // The owner's session stream announces metadata changes separately from its active turn.
            await loadMessages(modelContext: modelContext, isRoutineReconciliation: true)
            if !Task.isCancelled { await reconnectStreamIfNeeded(modelContext: modelContext) }
        } else {
            if refreshActiveCache, let streamID = activeStreamID {
                await refreshPromptCache(sessionID: sessionID, streamID: streamID)
            }
            await syncWithServer(modelContext: modelContext, joinsLoadInFlight: false,
                                 isRoutineReconciliation: isRoutineReconciliation)
        }
        if !Task.isCancelled, mayChangeReactions { try? await refreshEarlierReactions() }
        // TAL-372: a background task that changed announces it the same way.
        await refreshBackgroundTasks()
    }

    private func refreshPromptCache(sessionID: String, streamID: String) async {
        promptCacheRefreshGeneration &+= 1
        let readGeneration = promptCacheRefreshGeneration
        let navigation = sendOwnershipGeneration
        let attachment = ownerAttachment
        guard let session = try? await client.session(id: sessionID, includeMessages: false).session,
              !Task.isCancelled, self.sessionID == sessionID, session.sessionId == sessionID,
              activeStreamID == streamID, navigation == sendOwnershipGeneration,
              ownsCurrentCache, ownerAttachment == attachment,
              readGeneration == promptCacheRefreshGeneration else { return }
        applyPromptCache(from: ContextWindowSnapshot(session: session))
    }

    func refreshTranscriptIfActiveStreamCompleted(
        streamID expectedStreamID: String,
        modelContext: ModelContext? = nil
    ) async {
        await streamCoordinator.refreshTranscriptIfCompleted(
            streamID: expectedStreamID,
            modelContext: modelContext
        )
    }

    public func recoverStaleActiveStreamIfNeeded(
        now: Date = Date(),
        modelContext: ModelContext? = nil
    ) async {
        await streamCoordinator.recoverStaleStreamIfNeeded(now: now, modelContext: modelContext)
    }

    private var hasRunningLiveToolCall: Bool {
        liveToolCalls.contains { !$0.isCompleted }
    }

    private func saveActiveStreamSnapshotIfNeeded() {
        guard let sessionID,
              let activeStreamID,
              !hasCompletedCurrentResponse,
              // A chat closing after its server's reset cannot put the snapshot back (TAL-183).
              ownsCurrentCache
        else { return }

        ActiveChatStreamSnapshotStore.shared.save(
            ActiveChatStreamSnapshot(
                messages: messages,
                messagesOffset: messagesOffset,
                displayTitle: displayTitle,
                completedToolCallGroups: completedToolCallGroups,
                completedReasoningGroups: completedReasoningGroups,
                liveAssistantActivity: liveAssistantActivity,
                activeStreamLastEventID: streamCoordinator.lastEventID,
                streamingAssistantMessageID: streamingAssistantMessageID,
                toolCallAnchorMessageID: toolCallAnchorMessageID,
                reasoningAnchorMessageID: reasoningAnchorMessageID,
                contextWindowSnapshot: contextWindowSnapshot,
                localAttachmentPreviews: attachmentCoordinator.localAttachmentPreviews,
                recentMessagesOffset: recentMessagesOffset,
                recentHasOlderMessages: recentHasOlderMessages
            ),
            server: server,
            sessionID: sessionID,
            streamID: activeStreamID
        )
    }

    @discardableResult
    private func restoreActiveStreamSnapshotIfAvailable(streamID: String) -> String? {
        guard let sessionID,
              let snapshot = ActiveChatStreamSnapshotStore.shared.snapshot(
                server: server,
                sessionID: sessionID,
                streamID: streamID
              )
        else { return nil }

        let merge = Self.mergingLoadedMessages(messages, withActiveStreamSnapshot: snapshot)
        messages = withoutRestoredPendingSteers(merge.messages, shownBefore: messages)
        if merge.usedSnapshotMessagesOffset {
            messagesOffset = snapshot.messagesOffset
            hasOlderMessages = snapshot.messagesOffset > 0
            recentMessagesOffset = snapshot.recentMessagesOffset
            recentHasOlderMessages = snapshot.recentHasOlderMessages
        }
        displayTitle = displayTitle.isEmpty ? snapshot.displayTitle : displayTitle
        setCompletedToolCallGroups(snapshot.completedToolCallGroups)
        completedReasoningGroups = snapshot.completedReasoningGroups
        liveAssistantActivity = snapshot.liveAssistantActivity
        // A snapshot taken before the run streamed anything names no live message; the
        // caller then picks the target from the load (TAL-316), not the merge's guess.
        streamingAssistantMessageID = snapshot.streamingAssistantMessageID == nil
            ? nil
            : merge.streamingAssistantMessageID ?? snapshot.streamingAssistantMessageID
        toolCallAnchorMessageID = Self.remappedAnchorMessageID(
            snapshot.toolCallAnchorMessageID,
            from: snapshot.streamingAssistantMessageID,
            to: streamingAssistantMessageID
        )
        reasoningAnchorMessageID = Self.remappedAnchorMessageID(
            snapshot.reasoningAnchorMessageID,
            from: snapshot.streamingAssistantMessageID,
            to: streamingAssistantMessageID
        )
        contextWindowSnapshot = contextWindowSnapshot ?? snapshot.contextWindowSnapshot
        attachmentCoordinator.mergeLocalAttachmentPreviews(snapshot.localAttachmentPreviews)
        scheduleStreamingScrollTrigger()
        return snapshot.activeStreamLastEventID
    }

    private func removeActiveStreamSnapshot(streamID: String?) {
        guard let sessionID,
              let streamID
        else { return }

        ActiveChatStreamSnapshotStore.shared.remove(
            server: server,
            sessionID: sessionID,
            streamID: streamID
        )
    }

    @discardableResult
    public func respondToApproval(_ choice: ApprovalChoice) async -> Bool {
        await pendingActionCoordinator.respondToApproval(choice)
    }

    @discardableResult
    public func skipApprovalsForCurrentSession() async -> Bool {
        await pendingActionCoordinator.skipApprovalsForCurrentSession()
    }

    @discardableResult
    public func disableApprovalBypassForCurrentSession() async -> Bool {
        await pendingActionCoordinator.disableApprovalBypassForCurrentSession()
    }

    public func loadToolsetsCatalog(query: String = "") async throws -> ToolsetsCatalog? {
        try await client.fetchToolsetsCatalog(sessionID: sessionID, toolsets: sessionToolsets?.names, query: query)
    }

    /// Queue writes in tap order, retaining the newest optimistic choice over older replies.
    @discardableResult
    public func saveSessionToolsets(_ names: [String]?) async -> Bool {
        guard !isUpdatingComposerConfiguration else { return false }
        let original = sessionToolsets
        sessionToolsets = SessionToolsets(names: names)
        guard let sessionID else { return true }
        toolsetsWriteGeneration += 1
        let generation = toolsetsWriteGeneration
        let previous = toolsetsWriteTask
        composerConfigurationErrorMessage = nil
        let task = Task { @MainActor in
            var result = original
            var uncertainty = unconfirmedToolsetsWriteError
            if let previous {
                let outcome = await previous.value
                result = outcome.selection
                uncertainty = outcome.uncertainty
            }
            var saved = false
            do {
                let response = try await client.setSessionToolsets(sessionID: sessionID, toolsets: names)
                result = SessionToolsets(names: response.enabledToolsets)
                uncertainty = nil
                saved = true
            } catch {
                if !APIError.isDefinitiveWriteFailure(error) {
                    // Never replay an uncertain write. Keep the choice if the read also fails.
                    result = SessionToolsets(names: names)
                    uncertainty = error
                    if let session = try? await client.session(id: sessionID, includeMessages: false).session,
                       session.statesEnabledToolsets {
                        result = SessionToolsets(names: session.enabledToolsets)
                        uncertainty = nil
                    }
                }
                if generation == toolsetsWriteGeneration {
                    lastError = error
                    composerConfigurationErrorMessage = error.localizedDescription
                }
            }
            if generation == toolsetsWriteGeneration, self.sessionID == sessionID {
                sessionToolsets = result
                unconfirmedToolsetsWriteError = uncertainty
                toolsetsWriteTask = nil
            }
            return (selection: result, saved: saved, uncertainty: uncertainty)
        }
        toolsetsWriteTask = task
        return await task.value.saved
    }

    func applyApprovalUpdate(_ update: ApprovalPendingResponse, sessionID: String) {
        pendingActionCoordinator.applyApprovalUpdate(update, sessionID: sessionID)
    }

    @discardableResult
    public func respondToClarification(_ responseText: String) async -> Bool {
        await pendingActionCoordinator.respondToClarification(responseText)
    }

    func applyClarificationUpdate(_ update: ClarificationPendingResponse, sessionID: String) {
        pendingActionCoordinator.applyClarificationUpdate(update, sessionID: sessionID)
    }

    private func startBtwStream(streamID: String, question: String) {
        streamCoordinatorSetWarningMessage(nil)
        activeBtwStreamID = streamID
        activeBtwQuestion = question
        activeBtwAnswer = ""
        activeBtwMessageID = appendLocalAssistantMessage(Self.btwMessageText(question: question, answer: nil, isLoading: true))

        btwStreamClient.start(url: client.chatStreamURL(streamID: streamID)) { [weak self] event in
            self?.handleBtwStreamEvent(event)
        }
    }

    private func handleBtwStreamEvent(_ event: SSEEvent) {
        switch event {
        case .warning(let message):
            streamCoordinatorSetWarningMessage(message)
        case .token(let text):
            activeBtwAnswer += text
            updateActiveBtwMessage(isLoading: true)
        case .interimAssistant(let payload):
            guard payload.alreadyStreamed != true else { break }
            let text = payload.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !text.isEmpty else { break }
            if activeBtwAnswer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                activeBtwAnswer = text
            } else {
                activeBtwAnswer += "\n\n\(text)"
            }
            updateActiveBtwMessage(isLoading: true)
        case .done:
            updateActiveBtwMessage(isLoading: false)
        case .approvalPending, .clarificationPending, .settledSession, .sessionSnapshot:
            break
        case .streamEnd, .cancelled:
            finishBtwStream()
        case .error(let message, _, _):
            activeBtwAnswer = "Error: \(message)"
            updateActiveBtwMessage(isLoading: false)
            finishBtwStream()
        case .transportError(let message):
            activeBtwAnswer = "Error: \(message)"
            updateActiveBtwMessage(isLoading: false)
            finishBtwStream()
        case .heartbeat, .ignored, .reasoning, .toolStarted, .toolProgress, .toolCompleted, .title, .metering, .steerConsumed, .steerPending, .steerWithdrawn, .notices, .planProgress, .connectionOperation,
             .runStatus, .compressing, .compressed:
            break
        }
    }

    private func updateActiveBtwMessage(isLoading: Bool) {
        guard let activeBtwMessageID, let activeBtwQuestion else { return }
        updateLocalMessage(
            id: activeBtwMessageID,
            content: Self.btwMessageText(
                question: activeBtwQuestion,
                answer: activeBtwAnswer,
                isLoading: isLoading
            )
        )
    }

    private func finishBtwStream() {
        btwStreamClient.stop()
        activeBtwStreamID = nil
        activeBtwMessageID = nil
        activeBtwQuestion = nil
        activeBtwAnswer = ""
    }

    private func stopBackgroundPolling(clearTrackedPrompts: Bool) {
        backgroundPollTask?.cancel()
        backgroundPollTask = nil
        if clearTrackedPrompts {
            backgroundTasks = []
            backgroundPinnedCount = nil
            backgroundOwnerWork = nil
            backgroundDelegationRead = nil
            // A read still in flight belongs to what was just cleared.
            backgroundReadShown = backgroundReadsStarted
        }
    }

    /// TAL-372: reload the session's background records. A failed read keeps what is shown; reading consumes nothing.
    public func refreshBackgroundTasks() async {
        guard let sessionID, !isViewingCachedData else { return }
        let read = beginBackgroundRead()
        guard let response = try? await client.backgroundTasks(sessionID: sessionID), applyBackgroundRead(response, read) else { return }
        if backgroundWorkNeedsRefresh {
            startBackgroundPollingIfNeeded()
        }
    }

    /// TAL-1337: the chat and profile a Background Work read or control was sent for. An owner fences its rows the same
    /// way, so a reply for another scope never reaches what is shown.
    private struct BackgroundWorkScope: Equatable {
        let sessionID: String?
        let profile: String?
    }

    private struct BackgroundRead {
        let scope: BackgroundWorkScope
        let sequence: Int
        let activityGeneration: Int
    }

    private var backgroundWorkScope: BackgroundWorkScope { BackgroundWorkScope(sessionID: sessionID, profile: currentProfile) }

    private func beginBackgroundRead() -> BackgroundRead {
        backgroundReadsStarted &+= 1
        return BackgroundRead(scope: backgroundWorkScope, sequence: backgroundReadsStarted, activityGeneration: streamCoordinator.sessionActivityGeneration)
    }

    /// Shows one read unless a newer one is already shown (an owner that restarted between them lists other rows) or the
    /// chat or profile changed: false when it kept what is shown. A run that started or ended since makes only the
    /// read's activity phase and worker count stale; its rows still carry work the Agent started meanwhile (TAL-2266).
    private func applyBackgroundRead(_ response: BackgroundTasksResponse, _ read: BackgroundRead) -> Bool {
        guard read.sequence > backgroundReadShown, read.scope == backgroundWorkScope else { return false }
        backgroundReadShown = read.sequence
        if read.activityGeneration == streamCoordinator.sessionActivityGeneration {
            streamCoordinator.applySessionActivityPhase(response.activityPhase)
            streamCoordinator.applyWorkerCount(response.workerCount)
        }
        backgroundTasks = response.tasks
        backgroundPinnedCount = response.pinnedCount
        backgroundOwnerWork = response.ownerWork
        backgroundDelegationRead = response.delegationStatus.map { (read.scope, $0) }
        return true
    }

    /// The full result of a finished task, from the server.
    public func backgroundResult(taskID: String) async -> String? {
        guard let sessionID else { return nil }
        return try? await client.backgroundResult(sessionID: sessionID, taskID: taskID).text
    }

    /// Dismissing is shared read state: the task leaves the card on every device and stays in the history.
    public func dismissBackgroundTask(taskID: String) async {
        guard let sessionID else { return }
        do {
            _ = try await client.dismissBackgroundTask(sessionID: sessionID, taskID: taskID)
        } catch {
            lastError = error
            return
        }
        await refreshBackgroundTasks()
    }

    /// TAL-1337: stops one row the server offers Stop on. Nil when the answer arrived for another chat or profile.
    public func stopBackgroundTask(taskID: String) async -> BackgroundControlOutcome? {
        await controlBackgroundTask { try await self.client.stopBackgroundTask(sessionID: $0, taskID: taskID) }
    }

    /// TAL-1337: a steering message for one owner subagent the server offers Steer on.
    public func steerBackgroundTask(taskID: String, text: String) async -> BackgroundControlOutcome? {
        await controlBackgroundTask { try await self.client.steerBackgroundTask(sessionID: $0, taskID: taskID, text: text) }
    }

    /// Sends one control once. Only the owner knows what it did, so every answer, a lost one included, rereads the
    /// roster; nothing is resent and no row changes before that read.
    private func controlBackgroundTask(_ send: (String) async throws -> BackgroundControlResponse) async -> BackgroundControlOutcome? {
        guard let sessionID else { return nil }
        let scope = backgroundWorkScope
        let outcome: BackgroundControlOutcome
        do {
            outcome = BackgroundControlOutcome(serverOutcome: try await send(sessionID).outcome)
        } catch {
            outcome = APIError.isDefinitiveWriteFailure(error) ? .failed(error.localizedDescription) : .unconfirmed
        }
        guard scope == backgroundWorkScope else { return nil }
        await refreshBackgroundTasks()
        return outcome
    }

    /// While work runs or a completion awaits delivery, the card refreshes quietly; it stops once nothing changes.
    private func startBackgroundPollingIfNeeded() {
        guard backgroundPollTask == nil else { return }

        let pollingInterval = pollingIntervals.backgroundNanoseconds
        let sleep = pollingIntervals.sleep
        backgroundPollTask = Task { @MainActor [weak self] in
            pollingLoop: while !Task.isCancelled {
                try? await sleep(pollingInterval)
                guard !Task.isCancelled, let self else { break pollingLoop }
                guard let sessionID = self.sessionID else { continue }
                let read = self.beginBackgroundRead()
                let response: BackgroundTasksResponse
                do {
                    response = try await self.client.backgroundTasks(sessionID: sessionID)
                } catch APIError.http(statusCode: 404, body: _) {
                    // The server no longer serves this session's records: keep what is shown.
                    break pollingLoop
                } catch {
                    continue
                }
                guard !Task.isCancelled, self.sessionID == sessionID else { break pollingLoop }
                guard self.applyBackgroundRead(response, read) else { continue }
                guard self.backgroundWorkNeedsRefresh else { break pollingLoop }
            }

            if !Task.isCancelled {
                self?.backgroundPollTask = nil
            }
        }
    }

    @discardableResult
    private func appendInterimAssistant(_ payload: InterimAssistantStreamEvent) -> Bool {
        guard payload.alreadyStreamed != true else { return false }

        let text = payload.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !text.isEmpty else { return false }

        flushPendingStreamingContent()
        pendingReasoningTitles = []

        if let streamingAssistantMessageID,
           let index = messages.firstIndex(where: { $0.messageId == streamingAssistantMessageID }) {
            let existing = messages[index]
            let currentContent = existing.content ?? ""
            let shouldUseSeparator = currentContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            let separator = shouldUseSeparator ? "\n\n" : ""
            var updated = existing
            updated.content = currentContent + separator + text
            messages[index] = updated
            liveAssistantActivity.appendProse(separator + text)
            scheduleStreamingScrollTrigger()
            return true
        }

        return appendAssistantToken(text)
    }

    private func applyPromptCache(from snapshot: ContextWindowSnapshot) {
        contextWindowSnapshot = contextWindowSnapshot?.withPromptCache(snapshot.promptCache) ?? snapshot
    }

    private func applyCompletedStreamSession(_ completedSession: SessionDetail) {
        if let completedSessionID = completedSession.sessionId,
           let sessionID,
           completedSessionID != sessionID {
            return
        }

        streamCoordinator.applySessionActivityPhase(completedSession.activityPhase)
        applyReadOnlyState(from: completedSession)

        var didApplyCompletedTranscript = false
        if let completedMessages = completedSession.messages,
           !completedMessages.isEmpty {
            let currentTurnStart = messages.lastIndex(where: Self.isOrdinaryUserTurnBoundary) ?? -1
            let currentTurn = messages.dropFirst(currentTurnStart + 1)
            let preservesSteeringTurn = currentTurn.contains(where: \.isLocalSteeringHint)
                && !currentTurn.contains { $0.activityScene?.hasConsumedSteering == true }
            if preservesSteeringTurn {
                archiveLiveActivityIfNeeded()
            }
            let previousMessages = messages
            let previousMessagesOffset = messagesOffset
            let reloadedMessages = Self.mergingLoadedMessages(
                completedMessages,
                withCachedLocalOptimisticMessages: messages
            )
            applyReloadedMessages(
                reloadedMessages,
                from: completedSession,
                previousMessages: previousMessages,
                previousMessagesOffset: previousMessagesOffset
            )
            if !preservesSteeringTurn {
                archiveLiveActivityIfNeeded()
            }
            didApplyCompletedTranscript = true
        }

        if let title = completedSession.title {
            applyLiveActivitySessionTitle(title)
        }

        applyServerWorkspace(completedSession.workspace, name: completedSession.workspaceName, placeLabel: completedSession.placeLabel)
        if completedSession.model != nil { currentModelOptionID = completedSession.modelOptionID }
        currentModel = completedSession.model ?? currentModel
        currentModelProvider = completedSession.modelProvider ?? currentModelProvider
        currentProfile = completedSession.profile ?? currentProfile

        contextWindowSnapshot = ContextWindowSnapshot(session: completedSession)
        if didApplyCompletedTranscript || completedSession.toolCalls != nil {
            let rebuiltToolCallGroups = ToolCallGroup.groups(
                messages: messages,
                messageOffset: messagesOffset
            )
            // The server's resolved calls are authoritative; the live cards stand in only when the transcript has none
            // for the current turn.
            let currentTurnAnchors = Set(TranscriptTurnClassifier.currentTurnAssistantAnchorIDs(
                in: messages,
                messageOffset: messagesOffset
            ))
            if !liveToolCalls.isEmpty,
               !rebuiltToolCallGroups.contains(where: { $0.anchorMessageID.map(currentTurnAnchors.contains) == true }) {
                let fallbackAnchorMessageID = currentTurnToolCallFallbackAnchorMessageID()
                setCompletedToolCallGroups(rebuiltToolCallGroups + [
                    ToolCallGroup(
                        id: "completed-live-tools-\(fallbackAnchorMessageID ?? "unanchored")",
                        anchorMessageID: fallbackAnchorMessageID,
                        toolCalls: liveToolCalls
                    )
                ])
            } else {
                setCompletedToolCallGroups(rebuiltToolCallGroups)
            }
            liveAssistantActivity.removeAll()
        }

        if didApplyCompletedTranscript {
            completedReasoningGroups = []
            toolCallAnchorMessageID = nil
            reasoningAnchorMessageID = nil
            attachmentCoordinator.removeAllLocalPreviews()
            scheduleStreamingScrollTrigger()
        }
    }

    private func setCompletedToolCallGroups(_ groups: [ToolCallGroup]) {
        let lookup = ToolCallGroupAnchorLookup(groups: groups)
        guard completedToolCallGroups != groups else { return }

        completedToolCallGroups = groups
        completedToolCallGroupLookup = lookup
    }

    private func archiveLiveActivityIfNeeded() {
        guard !liveActivityRows.isEmpty else { return }
        archiveLiveReasoningIfNeeded()
        archiveLiveToolCallsIfNeeded()

        let currentAnchors = TranscriptTurnClassifier.currentTurnAssistantAnchorIDs(
            in: messages,
            messageOffset: messagesOffset
        )
        let currentAnchorSet = Set(currentAnchors)
        let anchorMessageID = [
            streamingAssistantMessageID,
            reasoningAnchorMessageID,
            toolCallAnchorMessageID
        ]
            .compactMap { $0 }
            .first(where: currentAnchorSet.contains)
            ?? currentAnchors.last
            ?? Self.latestAssistantAnchorID(in: messages, messageOffset: messagesOffset)
        if let anchorMessageID {
            archivedAssistantActivity[anchorMessageID] = liveActivityRows

            guard let messageIndex = messages.indices.last(where: {
                TranscriptTurnClassifier.anchorID(
                    for: messages[$0],
                    at: $0,
                    messageOffset: messagesOffset
                ) == anchorMessageID
            }) else { return }
            let message = messages[messageIndex]
            guard message.activityScene == nil, message.contentParts == nil else { return }
            var archived = message
            archived.contentParts = liveAssistantActivity.persistedContentParts
            messages[messageIndex] = archived
        }
    }

    private func appendCompletedToolCallGroup(_ group: ToolCallGroup) {
        setCompletedToolCallGroups(completedToolCallGroups + [group])
    }

    private func archiveLiveToolCallsIfNeeded() {
        guard !liveToolCalls.isEmpty else { return }

        appendCompletedToolCallGroup(
            ToolCallGroup(
                anchorMessageID: toolCallAnchorMessageID,
                toolCalls: liveToolCalls
            )
        )
    }

    private func currentTurnToolCallFallbackAnchorMessageID() -> String? {
        if let toolCallAnchorMessageID,
           messages.enumerated().contains(where: { index, message in
               TranscriptTurnClassifier.anchorID(for: message, at: index, messageOffset: messagesOffset) == toolCallAnchorMessageID
           }) {
            return toolCallAnchorMessageID
        }

        return TranscriptTurnClassifier.currentTurnAssistantAnchorIDs(in: messages, messageOffset: messagesOffset).first
            ?? Self.latestAssistantAnchorID(in: messages, messageOffset: messagesOffset)
    }

    private func archiveLiveReasoningIfNeeded() {
        guard !liveReasoningText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }

        completedReasoningGroups.append(
            ReasoningGroup(
                anchorMessageID: reasoningAnchorMessageID,
                text: liveReasoningText,
                titles: liveAssistantActivity.latestReasoningTitles
            )
        )
    }

    @discardableResult
    private func ensureStreamingAssistantMessage() -> String {
        if let streamingAssistantMessageID {
            return streamingAssistantMessageID
        }

        let messageID = "stream-\(UUID().uuidString)"
        streamingAssistantMessageID = messageID
        messages.append(
            ChatMessage(
                role: "assistant",
                content: "",
                timestamp: Date().timeIntervalSince1970,
                messageId: messageID
            )
        )
        return messageID
    }

    @discardableResult
    private func appendReasoning(_ text: String) -> Bool {
        guard !text.isEmpty else { return false }

        if !pendingAssistantTokenText.isEmpty {
            flushPendingStreamingContent()
        }

        // Mutate only via the coalesced flush.
        _ = ensureStreamingAssistantMessage()
        pendingReasoningText.append(contentsOf: text)
        scheduleStreamingContentFlush()
        return true
    }

    @discardableResult
    private func appendReasoning(_ payload: ReasoningStreamEvent) -> Bool {
        let titlesChanged = !payload.titles.isEmpty && payload.titles != pendingReasoningTitles
        if !payload.titles.isEmpty {
            pendingReasoningTitles = payload.titles
        }
        if let groupID = payload.groupID, groupID != pendingReasoningGroupID {
            // A new group's reasoning starts its own row.
            flushPendingStreamingContent()
            pendingReasoningGroupID = groupID
        }
        if let disclosureKey = payload.disclosureKey, disclosureKey != pendingReasoningDisclosureKey {
            // A new segment's reasoning starts its own row, under the key its settled row will carry.
            flushPendingStreamingContent()
            pendingReasoningDisclosureKey = disclosureKey
        }
        if payload.text.isEmpty, !payload.titles.isEmpty {
            if !pendingReasoningText.isEmpty {
                flushPendingStreamingContent()
            }
            return liveAssistantActivity.updateLatestReasoningTitles(payload.titles) || titlesChanged
        }
        return appendReasoning(payload.text) || titlesChanged
    }

    @discardableResult
    private func flushReasoningChunks() -> Bool {
        guard !pendingReasoningText.isEmpty else { return false }

        let appendedText = pendingReasoningText
        pendingReasoningText = ""

        let messageID = ensureStreamingAssistantMessage()
        if reasoningAnchorMessageID == nil {
            reasoningAnchorMessageID = messageID
        }

        liveAssistantActivity.appendReasoning(
            appendedText,
            titles: pendingReasoningTitles,
            groupID: pendingReasoningGroupID,
            disclosureKey: pendingReasoningDisclosureKey
        )
        return true
    }

    @discardableResult
    private func appendToolCall(_ payload: ToolStreamEvent) -> Bool {
        flushPendingStreamingContent()
        pendingReasoningTitles = []

        let messageID = ensureStreamingAssistantMessage()
        if toolCallAnchorMessageID == nil {
            toolCallAnchorMessageID = messageID
        }

        companionFocus.follow(payload.focusPath, callID: payload.stableID)
        var call = ToolCall(
            id: payload.stableID ?? "live-tool-\(UUID().uuidString)",
            name: payload.name,
            preview: payload.preview,
            args: payload.args,
            argsFields: payload.argsFields,
            rawArgs: payload.rawArgs,
            kind: payload.kind,
            verb: payload.verb,
            app: payload.app,
            target: payload.target,
            progress: payload.progress,
            isHidden: payload.isHidden
        )
        call.timerStart = payload.startedAt
        call.screenAction = payload.screenAction
        call.displayFlags = payload.displayFlags
        liveAssistantActivity.appendTool(
            call,
            groupID: payload.groupID,
            group: payload.group
        )
        scheduleStreamingScrollTrigger()
        return true
    }

    @discardableResult
    private func updateToolProgress(_ payload: ToolStreamEvent) -> Bool {
        guard let stableID = payload.stableID else { return false }
        if let index = liveToolCallCompletionIndex(for: payload) {
            return liveAssistantActivity.updateTool(at: index) { call in
                var call = call
                call.progress = payload.progress
                return call
            }
        }
        // A reload can attach after the start frame. Continue the server's existing scene row in place.
        guard !liveToolCalls.contains(where: { $0.id == stableID }),
              let message = messages.last(where: { $0.activityScene?.terminalState == "running" }),
              var call = AssistantActivityTimeline.authoritativeScene(message: message)?.toolCalls
                .first(where: { $0.id == stableID && !$0.isCompleted })
        else { return false }
        call.progress = payload.progress
        liveAssistantActivity.appendTool(call)
        return true
    }

    private func clearLiveToolProgress() {
        // A reloaded scene may end before another tool frame arrives. Keep the server snapshot intact and
        // supply cleared tool overlays through the same archive the transcript reads after the stream ends.
        for (index, message) in messages.enumerated() where message.activityScene?.terminalState == "running" {
            guard let scene = AssistantActivityTimeline.authoritativeScene(message: message),
                  scene.toolCalls.contains(where: { $0.progress != nil }) else { continue }
            let anchor = TranscriptTurnClassifier.anchorID(for: message, at: index, messageOffset: messagesOffset)
            var archive = AssistantActivityTimeline(rows: archivedAssistantActivity[anchor] ?? [])
            let existingIDs = Set(archive.toolCalls.map(\.id))
            for call in scene.toolCalls where call.progress != nil && !existingIDs.contains(call.id) {
                archive.appendTool(call)
            }
            archivedAssistantActivity[anchor] = archive.rows
        }
        liveAssistantActivity.clearToolProgress()
        for anchor in Array(archivedAssistantActivity.keys) {
            var archive = AssistantActivityTimeline(rows: archivedAssistantActivity[anchor] ?? [])
            archive.clearToolProgress()
            archivedAssistantActivity[anchor] = archive.rows
        }
    }

    @discardableResult
    private func completeToolCall(_ payload: ToolStreamEvent) -> Bool {
        companionFocus.complete(payload.focusPath, callID: payload.stableID, editDiff: payload.editDiff)
        let messageID = ensureStreamingAssistantMessage()
        if toolCallAnchorMessageID == nil {
            toolCallAnchorMessageID = messageID
        }

        guard let index = liveToolCallCompletionIndex(for: payload) else {
            flushPendingStreamingContent()
            var call = ToolCall(
                id: payload.stableID ?? "live-tool-\(UUID().uuidString)",
                name: payload.name,
                preview: payload.preview,
                args: payload.args,
                argsFields: payload.argsFields,
                rawArgs: payload.rawArgs,
                rawResult: payload.rawResult,
                kind: payload.kind,
                verb: payload.verb,
                app: payload.app,
                target: payload.target,
                resultView: payload.resultView,
                editDiff: payload.editDiff,
                duration: payload.duration,
                isError: payload.isError,
                isCompleted: true,
                isHidden: payload.isHidden,
                processID: payload.processID
            )
            call.displayFlags = payload.displayFlags
            call.screenAction = payload.screenAction
            liveAssistantActivity.appendTool(
                call,
                groupID: payload.groupID,
                group: payload.group
            )
            scheduleStreamingScrollTrigger()
            return true
        }

        _ = liveAssistantActivity.updateTool(at: index) {
            $0.applyingCompletionPayload(payload)
        }
        if let group = payload.group { liveAssistantActivity.setGroup(group) }
        scheduleStreamingScrollTrigger()
        return true
    }

    private func liveToolCallCompletionIndex(for payload: ToolStreamEvent) -> Int? {
        guard let stableID = payload.stableID?.nonEmptyReplayMatchText else { return nil }
        return liveToolCalls.lastIndex { toolCall in
            !toolCall.isCompleted && toolCall.matchesStableToolID(stableID)
        }
    }

    @discardableResult
    private func appendAssistantToken(_ token: String) -> Bool {
        guard !token.isEmpty else { return false }

        if !pendingReasoningText.isEmpty {
            flushPendingStreamingContent()
            pendingReasoningTitles = []
        }

        _ = ensureStreamingAssistantMessage()
        pendingAssistantTokenText.append(contentsOf: token)
        scheduleStreamingContentFlush()
        return true
    }

    @discardableResult
    private func flushAssistantTokens(holdingTrailingFragment: Bool = false) -> Bool {
        guard !pendingAssistantTokenText.isEmpty else {
            streamingRevealHeldFragment = false
            return false
        }

        // A paced tick moves the buffer through its last whitespace into the
        // visible message; a trailing fragment stays pending for one tick.
        let appendedContent: String
        if holdingTrailingFragment {
            let (shown, held) = StreamingWordDrain.revealCut(
                pendingAssistantTokenText,
                heldPreviousTick: streamingRevealHeldFragment
            )
            streamingRevealHeldFragment = !held.isEmpty
            guard !shown.isEmpty else { return false }
            appendedContent = shown
            pendingAssistantTokenText = held
        } else {
            appendedContent = pendingAssistantTokenText
            pendingAssistantTokenText = ""
            streamingRevealHeldFragment = false
        }

        let messageID = ensureStreamingAssistantMessage()
        if !liveReasoningText.isEmpty && reasoningAnchorMessageID == nil {
            reasoningAnchorMessageID = messageID
        }
        if !liveToolCalls.isEmpty && toolCallAnchorMessageID == nil {
            toolCallAnchorMessageID = messageID
        }

        if let index = messages.firstIndex(where: { $0.messageId == messageID }) {
            let existing = messages[index]
            var updatedMessage = existing
            updatedMessage.content = (existing.content ?? "") + appendedContent
            updateStreamingAssistantMessage(at: index, with: updatedMessage)
            liveAssistantActivity.appendProse(appendedContent)
            return true
        }

        messages.append(
            ChatMessage(
                role: "assistant",
                content: appendedContent,
                timestamp: Date().timeIntervalSince1970,
                messageId: messageID
            )
        )
        liveAssistantActivity.appendProse(appendedContent)
        return true
    }

    private func updateStreamingAssistantMessage(at messageIndex: Int, with message: ChatMessage) {
        let previousMessage = messages[messageIndex]
        isDeferringTranscriptMapping = true
        messages[messageIndex] = message
        isDeferringTranscriptMapping = false

        guard let transcriptIndex = displayedTranscriptMessages.lastIndex(where: { transcriptMessage in
            transcriptMessage.assistantSegments.contains { $0.message.messageId == message.messageId }
        }) else {
            recomputeDisplayedTranscriptMessages()
            return
        }

        let existingTranscriptMessage = displayedTranscriptMessages[transcriptIndex]
        let updatedSegments = existingTranscriptMessage.assistantSegments.map { segment in
            guard segment.message.messageId == message.messageId else { return segment }
            return TranscriptAssistantSegment(anchorID: segment.anchorID, message: message, rowKey: segment.rowKey)
        }
        guard let lastSegment = updatedSegments.last else {
            recomputeDisplayedTranscriptMessages()
            return
        }

        displayedTranscriptMessages[transcriptIndex] = TranscriptMessage(
            loadedIndex: existingTranscriptMessage.loadedIndex,
            renderID: existingTranscriptMessage.renderID,
            anchorID: lastSegment.anchorID,
            message: lastSegment.message,
            assistantSegments: updatedSegments,
            rowKey: existingTranscriptMessage.rowKey
        )

        // A streamed update reaches the reasoning cards only through candidates anchored at this message: its own
        // reasoning, or an archived group whose echo is stripped against its content.
        let anchorID = TranscriptTurnClassifier.anchorID(for: message, at: messageIndex, messageOffset: messagesOffset)
        if previousMessage.reasoning != nil || message.reasoning != nil
            || completedReasoningGroups.contains(where: { $0.anchorMessageID == anchorID }) {
            recomputeDisplayedReasoningGroups()
        }
    }

    @discardableResult
    private func enqueueQueuedSlashMessage(
        _ text: String,
        attachments: [PendingAttachment],
        atFront: Bool = false,
        steerID: String? = nil
    ) -> Int {
        let message = QueuedSlashMessage(text: text, attachments: attachments, steerID: steerID)
        if atFront {
            queuedSlashMessages.insert(message, at: 0)
        } else {
            queuedSlashMessages.append(message)
        }
        return queuedSlashMessages.count
    }

    /// Remove: drops a queued message and its files' saved draft copies (TAL-630).
    public func removeQueuedMessage(id: UUID) async {
        guard let message = takeQueuedMessage(id: id)?.message else { return }
        for fileName in message.attachments.compactMap(\.draftFileName) {
            await attachmentCoordinator.deleteDraftCopy(named: fileName)
        }
    }

    /// TAL-850: leaving the chat keeps what waited to send as its draft, queued texts first, and sends nothing. A steer
    /// the server may hold stays queued (TAL-441).
    public func moveQueuedMessagesToDraft(in draftStore: ChatDraftStore, for key: ChatDraftKey) async {
        let moved = queuedSlashMessages.filter { $0.steerID == nil }
        guard !moved.isEmpty else { return }
        queuedSlashMessages.removeAll { $0.steerID == nil }
        let draft = await draftStore.draft(for: key) ?? ChatDraft()
        let text = (moved.map(\.text) + [draft.text])
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .joined(separator: "\n\n")
        var attachments = draft.attachments
        for record in moved.flatMap(\.attachments).map(ChatDraftAttachment.init(pending:)) {
            guard let file = record.file, !attachments.contains(where: { $0.file == file }) else { continue }
            attachments.append(record)
        }
        draftStore.setDraft(text, for: key)
        draftStore.setAttachments(attachments, for: key)
    }

    /// Edit: takes a queued message out of the queue and puts it back in the composer with its files.
    public func editQueuedMessage(id: UUID) {
        guard let message = takeQueuedMessage(id: id)?.message else { return }
        attachmentCoordinator.restorePendingAttachments(message.attachments)
        if !message.text.isEmpty { returnedComposerTexts.append(message.text) }
    }

    /// Send now: steers a queued text message into the running reply instead of waiting for it to end;
    /// a steer the run cannot take queues it again, as `/steer` does, and a send that cannot start puts it back.
    public func sendQueuedMessageNow(id: UUID) async {
        guard !isSendingQueuedMessage,
              queuedMessagePreviews.first(where: { $0.id == id })?.canSendNow == true,
              let (message, index) = takeQueuedMessage(id: id)
        else { return }
        guard activeStreamID != nil else {
            // Nothing running to steer into: it goes first, and the queue sends it.
            queuedSlashMessages.insert(message, at: 0)
            drainQueuedSlashMessageIfIdle()
            return
        }
        isSendingQueuedMessage = true
        // A steer the run refuses queues again with the message's own files, never the composer's.
        let result = await steerResponseFromSlashCommand(message.text, requeuedAttachments: message.attachments)
        isSendingQueuedMessage = false
        if case .unsupported(let notice) = result {
            // Back in place, with no drain: a send that keeps failing must not retry in a loop (issue #202).
            queuedSlashMessages.insert(message, at: min(index, queuedSlashMessages.count))
            showNotice(notice, level: .warn)
            return
        }
        if case .executed(let notice?) = result { showNotice(notice) }
        // A reply that ended meanwhile skipped its drain while this one held the queue.
        drainQueuedSlashMessageIfIdle()
    }

    /// TAL-441: a queued copy of a failed steer may be on the server, which cannot say whether it never arrived or the
    /// Agent took it, so it stays as it is until the server reports it or the run ends.
    private func takeQueuedMessage(id: UUID) -> (message: QueuedSlashMessage, index: Int)? {
        guard let index = queuedSlashMessages.firstIndex(where: { $0.id == id }),
              queuedSlashMessages[index].steerID == nil
        else { return nil }
        return (queuedSlashMessages.remove(at: index), index)
    }


    /// TAL-441: the server reported a steer whose request failed, so it owns the message; the queued copy goes.
    @discardableResult
    private func dropQueuedCopy(ofSteer id: String) -> Bool {
        guard let index = queuedSlashMessages.firstIndex(where: { $0.steerID == id }) else { return false }
        attachmentCoordinator.restorePendingAttachments(queuedSlashMessages.remove(at: index).attachments)
        return true
    }

    private func drainQueuedSlashMessageIfIdle() {
        // `isSendingVoiceNote` belongs here alongside `isStartingChat`: `sendMessage`
        // rejects while a voice note owns the pipeline, so draining then would only
        // dequeue and immediately requeue. `sendVoiceNote` re-triggers the drain when
        // it releases the pipeline, including when it fails without starting a stream.
        guard activeStreamID == nil,
              !isStartingChat,
              !isSendingVoiceNote,
              !isSendingQueuedMessage,
              !queuedSlashMessages.isEmpty
        else { return }

        let next = queuedSlashMessages.removeFirst()
        isSendingQueuedMessage = true

        Task { @MainActor in
            let outcome = await performMessageSend(next.text, queuedAttachments: next.attachments, modelContext: nil)
            let sent = outcome.didStart
            if !sent {
                queuedSlashMessages.insert(next, at: 0)
                // No caller awaits a queued send, so its error goes to `queuedSendFailure` for ChatView's
                // `onAPIError` (an expired sign-in reauthenticates), while `sendErrorMessage` already shows
                // it in the chat. The message stays queued for the next natural trigger, never an immediate retry.
                if let error = outcome.error {
                    queuedSendFailure = ChatSendFailure(error: error)
                }
            }
            isSendingQueuedMessage = false
            // Only chain-drain after a *successful* send. A failed send requeues the message and
            // waits for the next natural trigger (a queue append, stream completion, or an explicit
            // user send) instead of immediately re-firing the drain — which, with a persistently
            // failing send, was a tight retry loop hammering the network and CPU (issue #202).
            if sent, activeStreamID == nil {
                drainQueuedSlashMessageIfIdle()
            }
        }
    }

    @discardableResult
    private func updateTitle(_ payload: TitleStreamEvent) -> Bool {
        if let payloadSessionID = payload.sessionId, payloadSessionID != sessionID {
            return false
        }

        guard let title = payload.title else { return false }
        applyLiveActivitySessionTitle(title)
        return true
    }

    private func refreshCompletedResponseTitleIfNeeded() {
        guard !isRefreshingCompletedResponseTitle else { return }
        guard let sessionID else { return }

        isRefreshingCompletedResponseTitle = true
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { isRefreshingCompletedResponseTitle = false }

            do {
                let response = try await client.session(id: sessionID, includeMessages: false, messageLimit: nil)
                if let title = response.session?.title {
                    applyLiveActivitySessionTitle(title)
                }
            } catch {
                // Title refresh is opportunistic; the transcript has already completed successfully.
            }
        }
    }

    private func applyLiveActivitySessionTitle(_ title: String) {
        displayTitle = Self.displayTitle(from: title)
        liveActivityManager.update(.sessionTitle(displayTitle))
    }

    private func finishListening() {
        talkAudioFinish = nil
        activeListenPlayerID = nil
        activeListenRequestID = nil
        listenAudioPlayer = nil
        listeningMessageID = nil
        listenNowPlayingRefreshTask?.cancel()
        listenNowPlayingRefreshTask = nil
        clearListenPlaybackState()
        releaseListenAudioSession()
    }

    /// Releases the shared session so any audio we interrupted can resume. A chat whose Listen never
    /// played skips it: closing every chat would otherwise block the main thread on the audio server (TAL-1549).
    private func releaseListenAudioSession() {
        guard listenHoldsAudioSession else { return }
        listenHoldsAudioSession = false
        listenAudioSession.deactivate()
    }

    /// Talk mode keeps its own voice-chat session through a reply's start, pause and resume (TAL-1474).
    private func activateListenAudioSession() {
        guard talkAudioFinish == nil else { return }
        listenHoldsAudioSession = true
        listenAudioSession.activate()
    }

    private func beginListenPlaybackPreparation(for context: MessageActionContext) {
        listenPlaybackTitle = String(localized: "Talaria response \(context.visibleIndex + 1)")
        listenPlaybackPhase = .loading
        listenPlaybackElapsedTime = 0
        listenPlaybackDuration = 0
        listenPlaybackScrubTime = nil
        stopListenPlaybackTicker()
        listenRemoteControlCenter.clear()
    }

    private func clearListenPlaybackState() {
        listenPlaybackPhase = .idle
        listenPlaybackElapsedTime = 0
        listenPlaybackDuration = 0
        listenPlaybackScrubTime = nil
        stopListenPlaybackTicker()
        listenRemoteControlCenter.clear()
    }

    /// Attempts to start playback of Listen audio, the server's or the on-device voice's.
    /// Returns `false` when the bytes can't be decoded into a player or playback fails to
    /// start, so the caller can fall back to the on-device voice; the loading bar stays.
    private func startListenAudioPlayback(_ audioData: Data) -> Bool {
        guard let player = try? listenAudioPlayerFactory(audioData) else {
            return false
        }
        return startListenAudioPlayback(player)
    }

    /// Every Listen and Talk mode reply plays through here, so Now Playing and the remote controls cover each.
    private func startListenAudioPlayback(_ player: any ListenAudioPlaying) -> Bool {
        let playerID = ObjectIdentifier(player)
        player.onFinish = { [weak self] in
            self?.handleListenPlayerCompletion(for: playerID)
        }
        player.prepareToPlay()
        player.rate = Float(listenPlaybackSpeed.rawValue)

        // Activate the session only once decodable audio is in hand, immediately
        // before playback, so the network wait or the on-device render never held it
        // (review on #35). Routes speech to the speaker, not the earpiece (#252). If
        // `play()` fails, release it so other audio resumes while the on-device voice renders.
        activateListenAudioSession()
        guard player.play() else {
            releaseListenAudioSession()
            return false
        }

        listenPlaybackScrubTime = nil
        configureListenRemoteControls()
        listenAudioPlayer = player
        activeListenPlayerID = playerID
        listenPlaybackPhase = .playing
        startListenPlaybackTicker()
        updateListenPlaybackProgressFromPlayer()
        updateListenNowPlaying()
        return true
    }

    private func pauseListenPlayback() {
        guard listenPlaybackPhase == .playing, let player = listenAudioPlayer else { return }
        player.pause()
        updateListenPlaybackProgressFromPlayer()
        listenPlaybackPhase = .paused
        stopListenPlaybackTicker()
        updateListenNowPlaying()
    }

    private func resumeListenPlayback() {
        guard listenPlaybackPhase == .paused, let player = listenAudioPlayer else { return }
        player.rate = Float(listenPlaybackSpeed.rawValue)
        activateListenAudioSession()
        guard player.play() else { return }
        listenPlaybackPhase = .playing
        startListenPlaybackTicker()
        updateListenPlaybackProgressFromPlayer()
        updateListenNowPlaying()
    }

    private func seekListenPlayback(to time: TimeInterval) {
        guard let player = listenAudioPlayer else { return }
        let boundedTime = boundedListenPlaybackTime(time)
        player.currentTime = boundedTime
        listenPlaybackElapsedTime = boundedTime
        updateListenNowPlaying()
    }

    private func boundedListenPlaybackTime(_ time: TimeInterval) -> TimeInterval {
        guard time.isFinite else { return 0 }
        let upperBound = listenPlaybackDuration > 0 ? listenPlaybackDuration : max(time, 0)
        return min(max(0, time), upperBound)
    }

    private func startListenPlaybackTicker() {
        stopListenPlaybackTicker()
        listenPlaybackTicker = startMainActorTicker(every: .milliseconds(200)) { [weak self] in
            self?.updateListenPlaybackProgressFromPlayer()
        }
    }

    private func stopListenPlaybackTicker() {
        listenPlaybackTicker?.cancel()
        listenPlaybackTicker = nil
    }

    private func updateListenPlaybackProgressFromPlayer() {
        guard listenPlaybackScrubTime == nil, let player = listenAudioPlayer else { return }
        listenPlaybackElapsedTime = boundedListenPlaybackTime(player.currentTime)
        listenPlaybackDuration = max(0, player.duration)
    }

    private func configureListenRemoteControls() {
        listenRemoteControlCenter.configure(
            play: { [weak self] in self?.resumeListenPlayback() },
            pause: { [weak self] in self?.pauseListenPlayback() },
            togglePlayPause: { [weak self] in self?.toggleListenPlaybackPlayPause() },
            changePlaybackPosition: { [weak self] position in self?.seekListenPlayback(to: position) }
        )
    }

    private func updateListenNowPlaying() {
        guard listenPlaybackPhase == .playing || listenPlaybackPhase == .paused else { return }
        listenRemoteControlCenter.update(ListenNowPlayingSnapshot(
            title: listenPlaybackTitle,
            duration: listenPlaybackDuration,
            elapsedTime: listenPlaybackElapsedTime,
            speed: listenPlaybackSpeed,
            isPlaying: listenPlaybackPhase == .playing
        ))
    }

    /// Completion routed from the Listen audio player. A stale callback from a superseded
    /// player must not clear the new listen state or deactivate the session.
    private func handleListenPlayerCompletion(for playerID: ObjectIdentifier) {
        guard playerID == activeListenPlayerID else { return }
        let talkFinish = talkAudioFinish
        finishListening()
        talkFinish?()
    }

    private func statusTokenLine() -> String {
        guard let contextWindowSnapshot else {
            return String(localized: "Unavailable")
        }

        let input = contextWindowSnapshot.inputTokens ?? 0
        let output = contextWindowSnapshot.outputTokens ?? 0
        let total = input + output
        let cost = contextWindowSnapshot.estimatedCost ?? 0

        if total == 0 && cost == 0 {
            return String(localized: "No token usage available")
        }

        let inputText = formatTokens(input)
        let outputText = formatTokens(output)
        guard cost > 0 else {
            return String(localized: "\(inputText) in / \(outputText) out")
        }

        return String(localized: "\(inputText) in / \(outputText) out (~\(cost.formattedCost(precision: 4)))")
    }

    private func providerFromModel(_ model: String) -> String? {
        let parts = model.split(separator: "/", maxSplits: 1).map(String.init)
        guard parts.count > 1 else { return nil }
        return parts[0]
    }

    private static func displayTitle(from title: String?) -> String {
        let trimmedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let trimmedTitle, !trimmedTitle.isEmpty else {
            return String(localized: "Untitled Session")
        }
        return trimmedTitle
    }

    private static func nonEmpty(_ value: String?) -> String? {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed?.isEmpty == false ? trimmed : nil
    }

    private static func compactModelTitle(_ modelID: String) -> String {
        let suffix = modelID.split(separator: "/").last.map(String.init) ?? modelID
        return suffix.replacingOccurrences(of: "gpt-", with: "GPT-", options: [.caseInsensitive])
    }

    private static let reasoningDisplayArgs: Set<String> = ["show", "hide", "on", "off"]
    private static let reasoningEffortArgs: Set<String> = ["none", "minimal", "low", "medium", "high", "xhigh"]
    private static let personalityClearArgs: Set<String> = ["none", "default", "clear"]

    private static func btwMessageText(question: String, answer: String?, isLoading: Bool) -> String {
        let trimmedAnswer = answer?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let body: String
        if trimmedAnswer.isEmpty {
            body = isLoading ? "..." : String(localized: "No answer produced.")
        } else {
            body = trimmedAnswer
        }

        return """
        **BTW** \(question)

        \(body)
        """
    }

    /// The iOS commands the server catalog lists (TAL-314), in its order, with their aliases.
    static func slashCommandHelpText(catalog: [AgentCommand]) -> String {
        let lines = catalog.filter { $0.isCatalogEntry && $0.isClientHandled && $0.runsOnIOS }.flatMap { entry -> [String] in
            guard let name = entry.name, let command = SlashCommandCatalog.command(named: name) else { return [] }
            let usage = ["/\(name)", command.argHint].compactMap { $0 }.joined(separator: " ")
            let aliases = (entry.aliases ?? []).map { "`/\($0)` - " + String(localized: "Alias for \("`/\(name)`")") }
            return ["`\(usage)` - \(command.description)"] + aliases
        }
        guard !lines.isEmpty else { return String(localized: "Check your connection, then try again.") }
        return ([String(localized: "Available mobile commands:"), ""] + lines).joined(separator: "\n")
    }
}

extension ChatViewModel: ChatPendingActionCoordinatorDelegate {
    var pendingActionSessionID: String? { sessionID }
    var pendingActionHasActiveStream: Bool { activeStreamID != nil || !serverCommands.isEmpty }
    var pendingActionHasRunningClarificationTool: Bool {
        liveToolCalls.contains {
            !$0.isCompleted && ($0.name?.lowercased() == "clarify" || $0.args?["questions"] != nil)
        }
    }
    var pendingActionIsStreamConnectionSuspended: Bool { isStreamConnectionSuspended }

    func pendingActionCoordinatorWillSubmitAction() {
        sendErrorMessage = nil
        lastError = nil
    }

    func pendingActionCoordinatorDidFailAction(_ error: Error) {
        lastError = error
        sendErrorMessage = error.localizedDescription
    }
}

extension ChatViewModel: ChatAttachmentCoordinatorDelegate {
    var attachmentSessionID: String? { sessionID }
    private var attachmentResourceContextID: String {
        [server.absoluteString, sessionID ?? ""].map { "\($0.utf8.count):\($0)" }.joined()
    }

    var attachmentContextID: String {
        let profile = requestProfileName ?? ""
        return "\(attachmentResourceContextID)\(profile.utf8.count):\(profile)"
    }
    var attachmentIsViewingCachedData: Bool { isViewingCachedData }

    func attachmentCoordinatorWillUpload() {
        lastError = nil
    }

    func attachmentCoordinatorDidFail(_ error: Error) {
        lastError = error
    }
}

extension ChatViewModel: ChatStreamCoordinatorDelegate {
    public var streamCoordinatorSessionID: String? { sessionID }
    public var streamCoordinatorDisplayTitle: String { displayTitle }
    public var streamCoordinatorHasRunningLiveToolCall: Bool { hasRunningLiveToolCall }
    public var streamCoordinatorHasPendingPrompt: Bool {
        pendingActionCoordinator.hasPendingPrompt
    }
    public var streamCoordinatorStreamingAssistantMessageID: String? {
        get { streamingAssistantMessageID }
        set {
            if newValue == nil {
                flushPendingStreamingContent()
            }
            streamingAssistantMessageID = newValue
        }
    }

    public func streamCoordinatorLoadMessages(modelContext: ModelContext?) async {
        await loadMessages(modelContext: modelContext)
    }

    public func streamCoordinatorLatestAssistantMessageID() -> String? {
        Self.latestAssistantMessageIDAfterLatestSteeringHint(in: messages)
    }

    public func streamCoordinatorServerTerminalState(turnID: String) -> String? {
        if let state = messages.last(where: { $0.turnId == turnID && $0.activityScene != nil })?.activityScene?.terminalState {
            // A running scene (TAL-374) is the turn's persisted work so far: the server states no outcome yet.
            return state == "running" ? nil : state
        }
        // ponytail: old-server fallback — a turn from a Web before settled-turn scenes states no outcome, so the latest
        // load's reply after the prompt counts as completed. Delete once every supported Web ships scene `terminal_state`.
        return latestServerLoadHadAssistantResponseAfterLatestUser ? "completed" : nil
    }

    public func streamCoordinatorStartAuxiliaryMonitoring() {
        companionFocus.runStarted(activeStreamID)
        pendingActionCoordinator.startMonitoring()
    }

    public func streamCoordinatorStopAuxiliaryMonitoring(clearPrompt: Bool) {
        if serverCommands.isEmpty {
            pendingActionCoordinator.stopMonitoring(clearPrompt: clearPrompt)
        }
    }

    public func streamCoordinatorSaveSnapshotIfNeeded() {
        flushPendingStreamingContent()
        saveActiveStreamSnapshotIfNeeded()
    }

    @discardableResult
    public func streamCoordinatorRestoreSnapshotIfAvailable(streamID: String) -> String? {
        restoreActiveStreamSnapshotIfAvailable(streamID: streamID)
    }

    public func streamCoordinatorRemoveSnapshot(streamID: String?) {
        removeActiveStreamSnapshot(streamID: streamID)
    }

    public func streamCoordinatorDrainQueuedSlashMessageIfIdle() {
        drainQueuedSlashMessageIfIdle()
    }

    public func streamCoordinatorRefreshCompletedResponseTitleIfNeeded() {
        refreshCompletedResponseTitleIfNeeded()
    }

    public func streamCoordinatorDidCompleteCurrentResponse(needsTranscriptRefresh: Bool, outcome: ResponseCompletionOutcome) {
        clearLiveToolProgress()
        responseCompletionNeedsTranscriptRefresh = needsTranscriptRefresh
        responseCompletionOutcome = outcome
        responseCompletionHapticTrigger += 1
    }

    public func streamCoordinatorDidFinishStream() {
        clearLiveToolProgress()
        flushPendingStreamingContent()
        responseCompletionNeedsTranscriptRefresh = false
    }

    public func streamCoordinatorDidReceiveErrorMessage(_ message: String) {
        sendErrorMessage = message
    }

    public func streamCoordinatorSetWarningMessage(_ message: String?) {
        streamWarningMessage = message
    }

    public func streamCoordinatorDidReceiveRecoveryError(_ error: Error) {
        lastError = error
        sendErrorMessage = error.localizedDescription
        ownsSendErrorForRecovery = true
    }

    public func streamCoordinatorDidConfirmRecovery() {
        // Stream activity proved recovery, so retract the warning this coordinator
        // raised — but only while it still owns the banner. A composer or send
        // error that landed since then belongs on screen.
        guard ownsSendErrorForRecovery else { return }

        sendErrorMessage = nil
        lastError = nil
    }

    @discardableResult
    public func streamCoordinatorAppendToken(_ text: String) -> Bool {
        appendAssistantToken(text)
    }

    @discardableResult
    public func streamCoordinatorAppendInterimAssistant(_ payload: InterimAssistantStreamEvent) -> Bool {
        appendInterimAssistant(payload)
    }

    @discardableResult
    public func streamCoordinatorAppendReasoning(_ payload: ReasoningStreamEvent) -> Bool {
        appendReasoning(payload)
    }

    @discardableResult
    public func streamCoordinatorAppendToolCall(_ payload: ToolStreamEvent) -> Bool {
        appendToolCall(payload)
    }

    @discardableResult
    public func streamCoordinatorUpdateToolProgress(_ payload: ToolStreamEvent) -> Bool {
        updateToolProgress(payload)
    }

    @discardableResult
    public func streamCoordinatorCompleteToolCall(_ payload: ToolStreamEvent) -> Bool {
        completeToolCall(payload)
    }

    @discardableResult
    public func streamCoordinatorUpdateTitle(_ payload: TitleStreamEvent) -> Bool {
        updateTitle(payload)
    }

    public func streamCoordinatorApplySettledSession(_ session: SessionDetail) {
        applyCompletedStreamSession(session)
    }

    /// TAL-1043: the owner's snapshot replaces the live text; the run's next output starts a fresh reply row.
    public func streamCoordinatorApplySessionSnapshot(_ session: SessionDetail, replayGap: Bool) {
        flushPendingStreamingContent()
        applyCompletedStreamSession(session)
        streamingAssistantMessageID = nil
        if replayGap {
            streamWarningMessage = String(localized: "Live history was truncated. The final answer will refresh from the owning Agent.")
        }
    }

    public func streamCoordinatorApplyPromptCacheMetering(_ usage: ContextWindowSnapshot) {
        applyPromptCache(from: usage)
    }

    @discardableResult
    public func streamCoordinatorApplyDone(_ payload: DoneStreamEvent) -> Bool {
        flushPendingStreamingContent()
        let currentStreamingAssistantID = streamingAssistantMessageID
        let hasCompletedTranscript = payload.session?.messages?.isEmpty == false
        if let completedSession = payload.session {
            applyCompletedStreamSession(completedSession)
        }
        if payload.session?.messages?.contains(where: { $0.activityScene?.hasConsumedSteering == true }) == true {
            // The finished scene renders its steers, even ones outside the loaded window; a steer the Agent never took
            // is withdrawn by the server (`steer_withdrawn`) and sent as its follow-up turn, so no local hint stays behind.
            removeUnresolvedSteeringHints()
        } else {
            settleAcceptedSteeringHints()
        }
        if let usage = payload.usage {
            // The terminal session is authoritative for the cache. Its usage can carry only turn counters.
            contextWindowSnapshot = usage.withPromptCache(contextWindowSnapshot?.promptCache)
        }
        let finalTokensPerSecond = payload.usage?.tokensPerSecond.flatMap {
            $0.isFinite && $0 > 0 ? $0 : nil
        }
        let finalDuration = payload.usage?.durationSeconds.flatMap {
            $0.isFinite && $0 >= 0 ? $0 : nil
        }
        if let currentStreamingAssistantID {
            let currentAssistantIndex = messages.firstIndex(where: { $0.messageId == currentStreamingAssistantID })
                ?? TranscriptTurnClassifier
                    .currentTurnAssistantAnchorIDs(in: messages, messageOffset: messagesOffset)
                    .last
                    .flatMap { currentAssistantAnchorID in
                        messages.indices.first { index in
                            TranscriptTurnClassifier.anchorID(
                                for: messages[index],
                                at: index,
                                messageOffset: messagesOffset
                            ) == currentAssistantAnchorID
                        }
                    }
            if let index = currentAssistantIndex {
                let totalDuration = finalDuration ?? messages[index].turnDuration
                let remainingDuration = totalDuration.map {
                    max(0, $0 - completedSteeringPhaseDuration(before: index))
                }
                messages[index] = messages[index].applyingTurnMetrics(
                    duration: remainingDuration,
                    tokensPerSecond: finalTokensPerSecond
                )
            }
        }
        return hasCompletedTranscript
    }

    private func completedSteeringPhaseDuration(before currentAssistantIndex: Int) -> Double {
        let precedingMessages = messages[..<currentAssistantIndex]
        let startIndex = precedingMessages.lastIndex(where: { message in
            Self.isOrdinaryUserTurnBoundary(message)
        }).map { $0 + 1 } ?? messages.startIndex

        return messages[startIndex..<currentAssistantIndex]
            .filter { $0.role == "assistant" }
            .compactMap(\.turnDuration)
            .reduce(0, +)
    }

    public func streamCoordinatorApplyApprovalUpdate(_ update: ApprovalPendingResponse) {
        guard let sessionID else { return }
        applyApprovalUpdate(update, sessionID: sessionID)
    }

    public func streamCoordinatorApplyClarificationUpdate(_ update: ClarificationPendingResponse) {
        guard let sessionID else { return }
        applyClarificationUpdate(update, sessionID: sessionID)
    }

    public func streamCoordinatorApplyConnectionOperation(_ view: ConnectorOperationView) {
        guard let sessionID else { return }
        pendingActionCoordinator.applyConnectionOperation(view, sessionID: sessionID)
    }

    @discardableResult
    public func streamCoordinatorConsumeSteeringHint(_ event: SteeringStreamEvent) -> Bool {
        if event.talariaActivity != nil {
            guard let steerID = event.steerId, !steerID.isEmpty else { return false }
            if closedSteerIDs.contains(steerID) || messages.contains(where: { $0.persistedSteerID == steerID }) {
                closeSteer(steerID)
                return false
            }
        }
        let consumed = consumeSteeringHint(id: event.steerId, text: event.text)
        if let activity = event.talariaActivity, let steerID = event.steerId {
            _ = prepareForSteeringMessage()
            if let index = messages.firstIndex(where: { $0.messageId == steerID }) {
                messages[index].talariaActivity = activity
            } else {
                messages.append(ChatMessage(role: "user", content: event.text, timestamp: event.consumedAt, messageId: steerID, name: SteeringHintState.consumed.rawValue, talariaActivity: activity))
            }
            return true
        }
        return consumed
    }

    public func streamCoordinatorApplyPendingSteer(_ steer: PendingSteer) {
        applyPendingSteer(steer)
    }

    public func streamCoordinatorWithdrawSteer(_ event: SteerWithdrawnEvent) {
        applyWithdrawnSteer(event)
    }

    public func streamCoordinatorCacheRunStatus(_ status: RunStatus?) {
        // Progress uses the transcript-cache cadence; server clears must reach offline storage immediately.
        guard status == nil, ownsCurrentCache, let sessionID, let context = runStatusCacheContext else { return }
        do {
            try CacheStore.cacheRunStatus(status, serverURL: server, sessionID: sessionID, in: context)
        } catch {
            cacheErrorMessage = error.localizedDescription
        }
    }

    public func streamCoordinatorApplyNotices(_ event: SessionNoticesEvent) {
        guard event.sessionId == nil || event.sessionId == sessionID else { return }
        noticesChangeCount += 1
        sessionNotices = event.notices
    }
}

#if DEBUG
extension ChatViewModel: UITestCacheOwner {
    /// A session load runs from its request until its `defer`, cache writes included; `isLoading` can stay set for a
    /// load the screen never started. A followed compression writes the run's status as it ends (TAL-1097).
    public var hasCacheWorkInFlight: Bool {
        !activeSessionLoadRequestGenerations.isEmpty || isLoadingOlderMessages || isCompressingSession
    }
}
#endif

// MARK: - Talk mode (TAL-1474)

extension ChatViewModel: TalkConversation {
    public func sendSpokenTurn(_ text: String) async -> TalkSendResult {
        let message = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !message.isEmpty, !isSubmittingMessage else { return .failed(String(localized: "Talk mode couldn't send that.")) }
        guard !isViewingCachedData else { return .failed(String(localized: "Reconnect to the server to send a message.")) }
        let waitForSession = talkSessionStart()
        guard sessionID != nil || waitForSession != nil else {
            return .failed(String(localized: "The server did not provide a session ID."))
        }
        let outcome = await performChatSend(
            sessionID: sessionID, localMessageID: "local-\(UUID().uuidString)", displayContent: message,
            messageForAPI: message, restoresAttachmentsOnFailure: false, voiceTurn: true, isTalkModeTurn: true, modelContext: nil,
            waitForSession: waitForSession, onRunStarted: talkRunStarted
        )
        if outcome.didStart { return .started }
        if outcome.voiceStopped { return .voiceStopped }
        return .failed(sendErrorMessage ?? outcome.error?.localizedDescription ?? String(localized: "Talk mode couldn't send that."))
    }

    public func prepareSpokenTurn() { _ = talkSessionStart() }

    /// One start of a new chat's session, shared by the words that began it and the turn's send. A start that failed
    /// is tried again by the next caller; one that succeeded leaves later turns nothing to wait for.
    private func talkSessionStart() -> (@MainActor () async -> Bool)? {
        guard let start = talkWaitForSession else { return nil }
        let task = talkSessionStarting ?? Task { [weak self] in
            let started = await start()
            self?.talkSessionStarting = nil
            if started { self?.talkWaitForSession = nil }
            return started
        }
        talkSessionStarting = task
        return { await task.value }
    }

    public var talkSessionID: String? { sessionID }
    public var talkEventsURL: URL? { sessionID.map { Endpoint.sessionStream(sessionID: $0, talk: true).url(relativeTo: client.baseURL) } }
    public var talkTurnID: String? { spokenRun?.turnID }

    public func adoptSpokenWakeup(streamID: String, turnID: String) {
        spokenRun = (streamID, turnID, true)
    }

    public var talkReplyText: String? {
        guard let spokenRun, let turnID = spokenRun.turnID else { return nil }
        guard activeStreamID == spokenRun.streamID else {
            return messages.first { $0.turnId == turnID && $0.spokenReply != nil }?.spokenReply
        }
        let parts = liveAssistantActivity.rows.compactMap { row -> String? in
            guard case .prose(let text) = row.content else { return nil }
            return Self.nonEmpty(text)
        }
        return Self.nonEmpty(parts.joined(separator: "\n\n"))
    }

    public var talkTurnIsRunning: Bool {
        if let spokenRun, spokenRun.automatic { return activeStreamID == spokenRun.streamID }
        return activeStreamID != nil || isStartingChat
    }

    /// A failed run reports its message here (`streamCoordinatorDidReceiveErrorMessage`).
    public var talkTurnFailure: String? {
        // An automatic reply may be played from history after a different turn has taken over.
        if spokenRun?.automatic == true { return nil }
        return sendErrorMessage
    }

    public var talkNeedsAttention: Bool { approvalPrompt != nil || clarificationPrompt != nil }

    public func playTalkAudio(_ player: any ListenAudioPlaying, onFinish: @escaping @MainActor () -> Void) -> Bool {
        stopListening()
        listenPlaybackTitle = displayTitle
        talkAudioFinish = onFinish
        guard startListenAudioPlayback(player) else {
            talkAudioFinish = nil
            return false
        }
        return true
    }

    public func stopTalkAudio() {
        guard talkAudioFinish != nil else { return }
        talkAudioFinish = nil
        stopListening()
    }

    public func stopTalkTurn() {
        let target = spokenRun?.streamID ?? activeStreamID
        Task {
            guard let target, self.activeStreamID == target else { return }
            await cancelActiveStream()
        }
    }

    public var talkSpeech: any TalkSpeechProviding { ServerTalkSpeech(client: client, deviceVoice: renderOnDeviceSpeech) }

    public func showTalkActivity(_ state: TalkModeState?) {
        liveActivityManager.showTalk(state, sessionID: sessionID, sessionTitle: displayTitle)
    }
}
