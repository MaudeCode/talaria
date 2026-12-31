import SwiftUI
import UIKit
import TalariaKit

/// Extends ScrollViewProxy with destination mounting before an ID navigation.
@MainActor
struct ChatTranscriptScrollProxy {
    let perform: (String, UnitPoint, Animation?, CGFloat?) -> Void

    func scrollTo(id: String, anchor: UnitPoint, animation: Animation? = nil, rowOffset: CGFloat? = nil) {
        perform(id, anchor, animation, rowOffset)
    }
}

struct ChatTranscriptView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.openURL) private var openURL
    @State private var scrollPositionController = ChatScrollPositionController()
    @State private var initialScrollAnchor: UnitPoint? = .bottom
    @State private var previousViewportWidth: CGFloat?
    @State private var preparedWidthChange = false
    @State private var didRestoreReadingRow = false
    /// Hides the rows until the restored reader's row reaches the top, so no frame shows the latest message first.
    @State private var isPlacingRestoredReader = false
    /// The reader scrolled by hand during this visit, so the unread rule never moves them (TAL-1484).
    @State private var didReaderScroll = false
    /// Older pages loaded so far to reach the server's unread row.
    @State private var pagesLoadedForUnreadRule = 0
    /// This transcript scrolled to the unread rule, so its own restore of the reader yields to that scroll.
    @State private var didPlaceUnreadRuleHere = false
    @State private var showsSearchLandingCue = true
    @State private var nativeScrollRevision = 0
    @State private var scrollDestination: (id: String, anchor: UnitPoint, animation: Animation?, rowOffset: CGFloat?)?
    @State private var findBookmark: ChatScrollPositionController.ReadingBookmark?
    @State private var findLanding: FindLanding?
    @State private var scrollDestinationNeedsMount = false
    @State private var readyScrollRevision: Int?
    @State private var ownRowCache = ChatTranscriptRowCache()
    @State private var rowViewportTop: CGFloat = 0
    @State private var rowOriginY: CGFloat = 0
    @State private var pinnedRowIDs = Set<String>()
    @State private var isAdmittingHistory = false
    @State private var isHistoryNearTop = false
    @State private var historyCheckWasRefused = false
    @State private var historyRecheckRevision = 0
    @State private var historyLayoutRevision = 0
    /// Owns the transcript's message long press: one handler for every row,
    /// which is what lets a press be resolved against link geometry first.
    @State private var menuRegistry = ChatMessageMenuRegistry()

    let isLoading: Bool
    let errorMessage: String?
    let messages: [ChatMessage]
    /// Bumps when an excerpt changes (`ChatViewModel.excerptRevision`), so a stream tick compares one integer.
    let excerptRevision: Int
    let displayedTranscriptMessages: [TranscriptMessage]
    let branchedFrom: SessionBranchLink?
    let reasoningGroupsForAnchor: (String?) -> [ReasoningGroup]
    let completedToolCallGroupsForAnchor: (String?) -> [ToolCallGroup]
    let archivedActivityRowsForAnchor: (String?) -> [AssistantActivityRow]
    let earlierSceneRowsForTurn: (TranscriptMessage) -> [AssistantActivitySceneRow]
    let earlierSceneRowsLoadStateForTurn: (TranscriptMessage) -> ChatViewModel.EarlierSceneRowsLoadState
    let onLoadEarlierSceneRows: (TranscriptMessage) -> Void
    let liveReasoningText: String
    let liveActivityRows: [AssistantActivityRow]
    let reasoningAnchorMessageID: String?
    let liveToolCalls: [ToolCall]
    let toolCallAnchorMessageID: String?
    let streamingAssistantMessageID: String?
    let liveTokensPerSecond: Double?
    /// The run state is still being confirmed by the first session load (TAL-250).
    let showsRunStateCheck: Bool
    let clarificationPrompt: ClarificationPromptState?
    let showsThinkingAndToolCards: Bool
    let shouldFollowLatestMessage: Bool
    /// True while a disclosure toggle animates; suspends the bottom size-change
    /// anchor and follow-driven scrolls so the tapped row stays stationary.
    let isDisclosureSettling: Bool
    let latestTranscriptMessageRole: String?
    let isScrolledNearBottom: Bool
    let activeStreamID: String?
    /// Reads the stream's scroll trigger. Only `StreamingFollowTrigger` calls it, so a bump re-runs that leaf rather
    /// than the message list and the transcript (TAL-852).
    let streamingScrollTrigger: () -> Int
    let cacheFirstReconcileScrollToken: Int
    let transcriptMessageSpacing: CGFloat
    let transcriptBlockSpacing: CGFloat
    let transcriptBottomInsetHeight: CGFloat
    var confinesToDivisionPane = false
    /// Bumped by the scroll-to-latest chip above the composer.
    let scrollToBottomRequest: Int
    /// Bumped when a follow blocked by a settling disclosure is due.
    let followReplayRequest: Int
    let assistantName: String
    let localAttachmentPreviews: [String: [String: Data]]
    let listeningMessageID: String?
    let isViewingCachedData: Bool
    let isSessionReadOnly: Bool
    let canBranch: Bool
    let hasOlderMessages: Bool
    let isLoadingOlderMessages: Bool
    let isRegeneratingMessage: Bool
    let isEditingMessage: Bool
    let isForkingMessage: Bool
    let loadAttachmentImage: @MainActor (String) async -> Data?
    let loadAttachmentData: @MainActor (String) async -> Data?
    let loadTranscriptMediaImage: @MainActor (TranscriptMediaReference) async -> Data?
    let loadTranscriptMediaData: @MainActor (TranscriptMediaReference) async -> Data?
    let transcriptMediaCacheNamespace: String
    let actionContext: (ChatMessage, Int) -> MessageActionContext?
    let shouldRenderMessageRow: (ChatMessage) -> Bool
    let onLoadMessages: () async -> Void
    let onLoadOlderMessages: (@MainActor () -> Void) async -> Bool
    let onUpdateScrollMetrics: (ChatScrollMetrics) -> Void
    let onFollowEvent: (ChatScrollPolicy.FollowEvent) -> Void
    let onDisclosureToggle: () -> (() -> Void)
    /// Reports an automatic follow skipped by the guard, so one blocked only by
    /// a settling disclosure replays when the suspension ends.
    let onFollowSuppressed: () -> Void
    let onDismissKeyboard: () -> Void
    let onScrollToBottom: (ChatTranscriptScrollProxy) -> Void
    let onScrollToLatestTranscriptMessage: (ChatTranscriptScrollProxy) -> Void
    let onScrollToLatestContent: (ChatTranscriptScrollProxy, Bool) -> Void
    let onPreviewAttachment: (MessageAttachment, Data?) -> Void
    let onPreviewTranscriptMedia: @MainActor (TranscriptMediaReference) -> Void
    let onToggleListening: (MessageActionContext) -> Void
    let onSelectText: (MessageActionContext) -> Void
    let onRegenerate: (MessageActionContext) -> Void
    let onEdit: (MessageActionContext) -> Void
    let onFork: (MessageActionContext) -> Void
    let onCopy: (MessageActionContext) -> Void
    /// Non-nil shows the inline "Commit & Push" button under the latest assistant turn
    /// (issue #315, Slice C, surface B). Nil hides it (non-git chats, no changes, etc.).
    var inlineCommitContext: ChatInlineCommitContext? = nil
    var onInlineCommit: () -> Void = {}
    /// Non-nil shows the turn-end "File changes" recap card under the latest assistant turn
    /// (issue #316, Slice D, surface B). Nil hides it (non-git chats, no changes, streaming).
    var turnChangesSummary: TurnFileChangeSummary? = nil
    var onOpenTurnDiff: () -> Void = {}
    var onOpenTurnFileDiff: (GitFile) -> Void = { _ in }
    /// Row state the session list keeps across a navigation rebuild, such as expanded disclosures (TAL-1477).
    var retainedRowCache: ChatTranscriptRowCache? = nil
    var retainedChat: RetainedChat? = nil
    /// The row to reopen at the top, for a reader who had scrolled away from the latest message before the rebuild.
    var restoredReadingRowID: String? = nil
    /// Reports each move of the reader, with the row at the top computed only when asked for, so a rebuild in the
    /// middle of a drag or deceleration, which ends no gesture, still knows where the reader was.
    var onReaderMoved: (() -> String?) -> Void = { _ in }
    /// TAL-1484: the server's first unread message this visit; its row shows the "New since you left" rule above it.
    var unreadFromMessageID: String? = nil
    /// The transcript is about to move the reader to the rule's row, named by its container id, away from the latest
    /// message.
    var onPlaceUnreadRule: (String) -> Void = { _ in }
    var isResolvingSearchLanding = false
    var searchLandingRowID: String? = nil
    var find: ChatFindPresentation? = nil
    var findRow: (String) -> String? = { _ in nil }

    private struct FindLanding {
        let selection: UUID
        let rowID: String
        var precision = 0
    }

    private var rowCache: ChatTranscriptRowCache { retainedRowCache ?? ownRowCache }

    private var isPlacingSearchResult: Bool {
        searchLandingRowID != nil && (!didRestoreReadingRow || isPlacingRestoredReader)
    }

    private var loadingSkeleton: some View {
        ChatTranscriptLoadingSkeletonView()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay(alignment: .bottomLeading) {
                // A cold open has nothing to paint yet; the check still says the run state is unconfirmed.
                if showsRunStateCheck {
                    RunStatusChip(ChatActiveRunStatusPresentation(kind: .checking), agentName: assistantName)
                        .padding()
                        .padding(.bottom, transcriptBottomInsetHeight)
                }
            }
            .adaptiveReadableContent(maxWidth: AdaptiveReadableContentWidth.chat)
    }

    var body: some View {
        if isResolvingSearchLanding || (isLoading && messages.isEmpty && clarificationPrompt == nil) {
            loadingSkeleton
        } else if let errorMessage, messages.isEmpty, clarificationPrompt == nil {
            ContentUnavailableView {
                Label("Could Not Load Messages", systemImage: "exclamationmark.triangle")
            } description: {
                Text(errorMessage)
            } actions: {
                Button("Try Again") {
                    Task { await onLoadMessages() }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(.bottom, transcriptBottomInsetHeight)
        } else if messages.isEmpty && clarificationPrompt == nil {
            ContentUnavailableView {
                Image(systemName: "bubble.left.and.bubble.right")
            } description: {
                Text("Send a message to start the conversation.")
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(.bottom, transcriptBottomInsetHeight)
            .contentShape(Rectangle())
            .onTapGesture {
                onDismissKeyboard()
            }
            // A transcript that empties and fills again (a `/clear` rolled back or reloaded) opens on its latest row.
            .onAppear { initialScrollAnchor = .bottom }
        } else {
            transcriptScrollView
        }
    }

    private var transcriptScrollView: some View {
        ScrollViewReader { proxy in
            GeometryReader { viewport in
                let viewportWidth = max(0, viewport.size.width)
                let contentWidth = transcriptContentWidth(for: viewportWidth)
                let readyRevision = readyScrollRevision

                ZStack(alignment: .bottom) {
                    ScrollView {
                        transcriptScrollContent(
                            proxy: proxy,
                            viewportWidth: viewportWidth,
                            contentWidth: contentWidth,
                            viewportFrame: viewport.frame(in: .global)
                        )
                        .opacity(isPlacingRestoredReader || isPlacingSearchResult ? 0 : 1)
                    }
                    .defaultScrollAnchor(initialScrollAnchor, for: .initialOffset)
                    // A follow scroll ends the initial anchor, but rows above the viewport keep measuring after it; while
                    // the reader follows the latest message, their growth keeps it in view instead of pushing it below
                    // the screen (TAL-2719).
                    .defaultScrollAnchor(isFollowingLatestContent ? .bottom : nil, for: .sizeChanges)
                    .task(id: isPlacingSearchResult) {
                        guard searchLandingRowID != nil, !isPlacingSearchResult else { return }
                        do { try await Task.sleep(for: .seconds(1)) } catch { return }
                        withAnimation(reduceMotion ? nil : ChatMotion.quickState(reduceMotion: false)) {
                            showsSearchLandingCue = false
                        }
                    }
                    .task(id: readyRevision) {
                        guard !Task.isCancelled, let revision = readyRevision, readyScrollRevision == revision,
                              revision == nativeScrollRevision,
                              let destination = scrollDestination else { return }
                        // A ready command has a unique revision. Resetting its
                        // own task ID adds a second change in the same frame and
                        // can prevent SwiftUI from starting the next command.
                        performScroll(to: destination.id, anchor: destination.anchor,
                                      animation: destination.animation, using: proxy, rowOffset: destination.rowOffset)
                    }
                    .onChange(of: find != nil) { _, searching in
                        if searching {
                            didReaderScroll = true
                            findBookmark = find?.bookmark ?? scrollPositionController.readingBookmark
                        } else {
                            findLanding = nil
                            if let bookmark = findBookmark {
                                findBookmark = nil
                                scrollCommands.scrollTo(id: bookmark.id, anchor: .top, rowOffset: bookmark.offset)
                            }
                        }
                    }
                    .task(id: find?.selection) {
                        guard let find, let match = find.match else { return }
                        let selection = find.selection
                        var row = findRow(match.messageId)
                        while row == nil, !Task.isCancelled {
                            guard await loadOlderMessagesPreservingPosition(proxy: proxy) else { break }
                            row = findRow(match.messageId)
                        }
                        guard !Task.isCancelled, find.selection == selection, let row else { return }
                        let rowID = Self.containerID(for: row)
                        findLanding = FindLanding(selection: selection, rowID: rowID)
                        scrollCommands.scrollTo(id: rowID, anchor: .top)
                    }
                    // After this update's own follow scrolls, so placing the reader at the rule wins over them.
                    // The row count re-runs it after each older page, until the row arrives.
                    .task(id: find == nil ? [unreadFromMessageID, unreadRuleRowID, String(displayedTranscriptMessages.count)] : []) {
                        guard find == nil else { return }
                        await placeUnreadRule(proxy: proxy)
                    }
                    .onChange(of: rowCache.layoutRevision) {
                        guard isFollowingLatestContent, !scrollPositionController.isNavigating,
                              !scrollPositionController.isUserInteracting else { return }
                        let latest = displayedTranscriptMessages.last.map { Self.containerID(for: $0.renderID) } ?? Self.emptyContainerID
                        guard scrollDestination?.id == latest else { return }
                        performScroll(to: latest, anchor: .bottom, animation: nil, using: proxy)
                    }
                    .onAppear {
                        retainedChat?.transcriptPositionController = scrollPositionController
                        scrollPositionController.onHoldAnchor = { id, anchor in
                            if scrollPositionController.isPreservingPosition {
                                if !scrollPositionController.scrollToMeasuredRow(id, anchor: anchor, animated: false) {
                                    proxy.scrollTo(id, anchor: anchor)
                                }
                            } else {
                                scrollCommands.scrollTo(id: id, anchor: anchor)
                            }
                        }
                        registerWidthChangePreparation()
                        scrollPositionController.onPreservationEnded = {
                            preparedWidthChange = false
                            releaseUnownedRowPins()
                        }
                        scrollPositionController.onNativeScrollLayoutComplete = { revision in
                            // Any navigation that lands, the restore's own or one that replaced it, places the reader.
                            if !scrollDestinationNeedsMount { isPlacingRestoredReader = false }
                            guard revision == nativeScrollRevision, scrollDestinationNeedsMount,
                                  let destination = scrollDestination,
                                  rowCache.containsRow(destination.id) else { return }
                            // Keep admission paused across the mount-to-navigation handoff.
                            scrollDestinationNeedsMount = false
                            beginNativeScroll(targetID: destination.id, anchor: destination.anchor, rowOffset: destination.rowOffset)
                            readyScrollRevision = nativeScrollRevision
                        }
                        if restoredReadingRowID != nil, !didRestoreReadingRow {
                            // Reopen where the reader was, not at the latest message (TAL-1477).
                            didRestoreReadingRow = true
                            isPlacingRestoredReader = true
                            placeRestoredReader()
                        }
                    }
                    .onDisappear {
                        if retainedChat?.transcriptPositionController === scrollPositionController {
                            retainedChat?.transcriptPositionController = nil
                        }
                        if retainedChat?.widthChangePreparation?.owner == ObjectIdentifier(scrollPositionController) {
                            retainedChat?.widthChangePreparation = nil
                        }
                        scrollPositionController.onHoldAnchor = nil
                        scrollPositionController.onPreservationEnded = nil
                        scrollPositionController.onNativeScrollLayoutComplete = nil
                        scrollDestination = nil
                        scrollDestinationNeedsMount = false
                        isPlacingRestoredReader = false
                    }
                    .frame(width: viewportWidth)
                    .refreshable {
                        if hasOlderMessages {
                            await loadOlderMessagesPreservingPosition(proxy: proxy)
                        } else {
                            await onLoadMessages()
                        }
                    }
                    .scrollDismissesKeyboard(.interactively)
                    .contentMargins(.bottom, transcriptBottomInsetHeight, for: .scrollContent)
                    .ignoresSafeArea(.container, edges: confinesToDivisionPane ? [] : .bottom)
                    .adaptiveSoftScrollEdges()
                    .simultaneousGesture(
                        TapGesture().onEnded {
                            guard clarificationPrompt == nil else { return }
                            onDismissKeyboard()
                        }
                    )
                }
                .frame(width: confinesToDivisionPane ? viewport.size.width : nil,
                       height: confinesToDivisionPane ? viewport.size.height : nil, alignment: .topLeading)
                .background(Color(.systemBackground))
                .overlay {
                    if isPlacingSearchResult {
                        loadingSkeleton.allowsHitTesting(false)
                    }
                }
                // The registered preparation is a copy of this view: one made while following would hold the latest
                // message through the next width change after the reader scrolled away (TAL-1052).
                .onChange(of: isFollowingLatestContent) { registerWidthChangePreparation() }
                .onGeometryChange(for: CGFloat.self, of: { max(0, $0.size.width) }) { width in
                    guard width > 0, width != previousViewportWidth else { return }
                    if previousViewportWidth != nil, !preparedWidthChange { preserveReaderForWidthChange() }
                    preparedWidthChange = false
                    previousViewportWidth = width
                }
                .onChange(of: excerptRevision) {
#if DEBUG
                    ChatBodyEvaluationRecorder.record("excerptHold")
#endif
                    guard !shouldFollowLatestMessage else { return }
                    scrollPositionController.holdVisiblePosition()
                }
                // A server window replacing the cached one can drop the row before the reader reaches it.
                .onChange(of: rowIDsWhilePlacingRestoredReader) {
                    if isPlacingRestoredReader { placeRestoredReader() }
                }
                .onChange(of: messages.count) {
                    if latestTranscriptMessageRole == "user" {
                        following { onScrollToLatestTranscriptMessage(scrollCommands) }
                    } else {
                        following { onScrollToLatestContent(scrollCommands, true) }
                    }
                }
                .onChange(of: scrollToBottomRequest) {
                    releasingPreservation { onScrollToBottom(scrollCommands) }
                }
                .background {
                    StreamingFollowTrigger(trigger: streamingScrollTrigger) {
                        following { onScrollToLatestContent(scrollCommands, true) }
                    }
                }
                .onChange(of: followReplayRequest) {
                    following { onScrollToLatestContent(scrollCommands, true) }
                }
                .onChange(of: cacheFirstReconcileScrollToken) {
                    // Cache-first reconcile (#289): the server transcript just replaced
                    // the lighter cached render, so snap back to the bottom (no
                    // animation) unless the reader has scrolled away in the meantime.
                    following { onScrollToLatestContent(scrollCommands, false) }
                }
                .onChange(of: clarificationPrompt?.id) {
                    guard clarificationPrompt != nil else { return }
                    following { onScrollToBottom(scrollCommands) }
                }
                .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
                    // The keyboard shrinks the viewport, so keep a following
                    // reader on the latest content. `isScrolledNearBottom` alone
                    // is too loose: its 80/160pt band still covers a reader who
                    // deliberately nudged up, and scrolling for them would reset
                    // the latch they just set.
                    if isScrolledNearBottom {
                        following { onScrollToBottom(scrollCommands) }
                    }
                }
            }
        }
    }

    private var scrollCommands: ChatTranscriptScrollProxy {
        ChatTranscriptScrollProxy { id, anchor, animation, rowOffset in
            initialScrollAnchor = nil
            scrollDestination = (id, anchor, animation, rowOffset)
            let isRow = rowCache.mountedIDs.contains(id) || rowCache.containsRow(id)
            scrollDestinationNeedsMount = isRow && !scrollPositionController.hasMeasuredRow(id)
            beginNativeScroll(targetID: isRow ? id : nil, anchor: anchor, rowOffset: rowOffset,
                              waitsForArrival: !scrollDestinationNeedsMount)
            if !scrollDestinationNeedsMount { readyScrollRevision = nativeScrollRevision }
        }
    }

    private func beginNativeScroll(targetID: String? = nil, anchor: UnitPoint = .top, rowOffset: CGFloat? = nil,
                                   waitsForArrival: Bool = true) {
        nativeScrollRevision += 1
        scrollPositionController.prepareNativeScroll(revision: nativeScrollRevision, targetID: targetID,
                                                     anchor: anchor, rowOffset: rowOffset, waitsForArrival: waitsForArrival)
    }

    private func performScroll(to id: String, anchor: UnitPoint, animation: Animation?, using proxy: ScrollViewProxy, rowOffset: CGFloat? = nil) {
        if !scrollPositionController.scrollToMeasuredRow(id, anchor: anchor, animated: animation != nil && !reduceMotion, rowOffset: rowOffset) {
            // SwiftUI cannot offset a row's top into the viewport; its top is the closest it can place.
            withAnimation(animation) {
                proxy.scrollTo(id, anchor: anchor == ChatScrollPositionController.unreadRuleAnchor ? .top : anchor)
            }
        }
    }

    /// The row showing the server's first unread message, which the rule sits above; nil when it is not displayed.
    private var unreadRuleRowID: String? {
        guard let unreadFromMessageID else { return nil }
        return displayedTranscriptMessages.first { $0.shows(rowKey: unreadFromMessageID) }?.renderID
    }

    /// Opens the visit with the rule in the top third, unless the reader already moved or a rebuilt transcript
    /// placed it before (TAL-1484).
    private func placeUnreadRule(proxy: ScrollViewProxy) async {
        guard unreadFromMessageID != nil, !didReaderScroll, retainedChat?.didPlaceUnreadRule != true else { return }
        guard let rowID = unreadRuleRowID else {
            // The server names a row up to 500 rows before the window it sent; ten 50-row pages reach any of them.
            guard hasOlderMessages, pagesLoadedForUnreadRule < 10 else { return }
            pagesLoadedForUnreadRule += 1
            _ = await loadOlderMessagesPreservingPosition(proxy: proxy)
            return
        }
        retainedChat?.didPlaceUnreadRule = true
        didPlaceUnreadRuleHere = true
        let containerID = Self.containerID(for: rowID)
        onPlaceUnreadRule(containerID)
        releasingPreservation {
            scrollCommands.scrollTo(id: containerID, anchor: ChatScrollPositionController.unreadRuleAnchor)
        }
    }

    /// Follow-driven scrolls run only while the latch is on and no disclosure
    /// toggle is mid-animation.
    private var isFollowingLatestContent: Bool {
        shouldFollowLatestMessage && !isDisclosureSettling
    }

    /// Identifies the whole transcript content so a scroll to its top can be
    /// expressed through SwiftUI.
    private var transcriptContentID: String { "chat-transcript-content" }

    /// The transcript's rows while they are hidden for a restored reader; empty otherwise, so nothing is compared.
    private var rowIDsWhilePlacingRestoredReader: [String] {
        isPlacingRestoredReader ? displayedTranscriptMessages.map(\.renderID) : []
    }

    /// Scrolls the hidden rows to the restored reader's row, or to the latest message, following it, when the transcript
    /// no longer has that row (TAL-2566). The rows show once that scroll lands.
    private func placeRestoredReader() {
        // This transcript's unread rule took over the placement; its scroll's landing shows the rows.
        guard let restoredReadingRowID, !didPlaceUnreadRuleHere else { return }
        if rowCache.containsRow(restoredReadingRowID) {
            if scrollDestination?.id != restoredReadingRowID {
                scrollCommands.scrollTo(id: restoredReadingRowID, anchor: .top)
            }
        } else {
            onScrollToBottom(scrollCommands)
        }
    }

    /// Lets the chat's owner prepare this transcript before it changes the width (`ChatViewModelCache.prepareForWidthChange`).
    private func registerWidthChangePreparation() {
        retainedChat?.widthChangePreparation = (ObjectIdentifier(scrollPositionController), preserveReaderForWidthChange)
    }

    private func preserveReaderForWidthChange() {
        guard !preparedWidthChange else { return }
        if retainedChat?.readingRowID == nil {
            onReaderMoved { scrollPositionController.readingAnchorRowID }
        }
        scrollPositionController.preserveForWidthChange(isFollowingLatest: isFollowingLatestContent)
        pinnedRowIDs = scrollPositionController.realizedRowsNearViewport
        if let id = scrollPositionController.preservationAnchorRowID { pinnedRowIDs.insert(id) }
        preparedWidthChange = scrollPositionController.isPreservingPosition
    }

    /// A tapped row is about to grow or shrink. Pin the reader to that row's top
    /// so a default anchor SwiftUI re-applies on the size change (seen at the
    /// exact top after a status-bar scroll) cannot move them.
    private func pinReaderForDisclosure(anchorRowID: String?) {
        scrollDestination = nil
        scrollDestinationNeedsMount = false
        let completion = onDisclosureToggle()
        let nearReader = scrollPositionController.realizedRowsNearViewport
        scrollPositionController.holdPosition(anchorRowID: anchorRowID, completion: completion)
        if scrollPositionController.isPreservingPosition {
            pinnedRowIDs = nearReader
            if let anchorRowID { pinnedRowIDs.insert(anchorRowID) }
        }
    }

    /// Reports the row's content-space top so position preservation can tell
    /// growth above it from growth below, and pins on this row when one of its
    /// disclosures toggles.
    private func positionAnchoredRow(_ row: some View, id: String) -> some View {
        let controller = scrollPositionController
        let revision = historyLayoutRevision
        return row
            .coordinateSpace(.named(ChatFindReveal.rowSpace))
            .environment(\.chatFindReveal, findReveal(for: id))
            .onGeometryChange(for: ChatScrollPositionController.RowGeometry.self) { [transcriptContentID] in
                ChatScrollPositionController.RowGeometry(revision: revision,
                    contentMinY: $0.frame(in: .named(transcriptContentID)).minY,
                    frame: $0.frame(in: .global))
            } action: {
                controller.recordRowGeometry($0, for: id)
            }
            .onAppear { controller.rowDidAppear(id) }
            .onDisappear { controller.forgetRow(id) }
            .chatDisclosureToggled {
                pinReaderForDisclosure(anchorRowID: id)
            }
    }

    private func findReveal(for rowID: String) -> ChatFindReveal? {
        guard let find, let landing = findLanding, landing.selection == find.selection,
              landing.rowID == rowID else { return nil }
        return ChatFindReveal(selection: landing.selection) { region, exact in
            let precision = exact ? 2 : 1
            guard find.selection == landing.selection, findLanding?.selection == landing.selection,
                  findLanding?.rowID == rowID, let previous = findLanding?.precision,
                  previous < precision, region.minY.isFinite else { return }
            findLanding?.precision = precision
            if !scrollPositionController.isNavigating,
               scrollPositionController.isRegionVisible(region, inRow: rowID, bottomOverlay: transcriptBottomInsetHeight) {
                return
            }
            scrollCommands.scrollTo(id: rowID, anchor: .top, rowOffset: max(0, region.minY - 12))
        }
    }

    /// Runs an automatic follow only while `isFollowingLatestContent` holds.
    /// A skipped one is reported so ChatView can replay it after settling.
    private func following(_ scroll: () -> Void) {
        guard isFollowingLatestContent else {
            onFollowSuppressed()
            return
        }
        releasingPreservation(scroll)
    }

    /// Deliberate scrolls end a disclosure pin first. The pin exists only to
    /// stop SwiftUI moving the reader on its own after a toggle.
    private func releasingPreservation(_ scroll: () -> Void) {
        scrollPositionController.cancelPreservation()
        scroll()
    }

    private func transcriptScrollContent(
        proxy: ScrollViewProxy,
        viewportWidth: CGFloat,
        contentWidth: CGFloat,
        viewportFrame: CGRect
    ) -> some View {
        TranscriptHistorySentinel(isAvailable: hasOlderMessages, isLoading: isLoadingOlderMessages,
                                  isNearTop: isHistoryNearTop, recheckRevision: historyRecheckRevision,
                                  pageRevision: historyLayoutRevision,
                                  canPrefetch: canPrefetchHistory,
                                  onLoad: { await loadOlderMessagesPreservingPosition(proxy: proxy) }) { historyIndicator in
            VStack(spacing: transcriptMessageSpacing) {
                if let branchedFrom { branchedFromButton(branchedFrom) }
                if hasOlderMessages { historyIndicator }
                if !displayedTranscriptMessages.isEmpty {
                    windowedTranscriptRows(viewportFrame: viewportFrame)
                } else {
                    VStack(spacing: transcriptMessageSpacing) { transcriptTailContent }
                        .id(Self.emptyContainerID)
                }
            }
            .padding(.top, 16)
            .coordinateSpace(.named(transcriptContentID))
            .frame(width: contentWidth, alignment: .leading)
            .padding(.horizontal, transcriptHorizontalPadding)
            // Centres the readable column; the scroll view stays full width.
            .frame(width: viewportWidth)
            .clipped()
            .chatDisclosureToggled {
                pinReaderForDisclosure(anchorRowID: nil)
            }
            .id(transcriptContentID)
            .environment(\.chatMessageMenuRegistry, menuRegistry)
            .environment(\.chatCodeBlockMargin, max(0, (viewportWidth - contentWidth) / 2 - transcriptHorizontalPadding))
            .background {
                ZStack {
                    ChatScrollObserver(
                        isStreaming: activeStreamID != nil,
                        scrollPositionController: scrollPositionController,
                        contentRevision: historyLayoutRevision,
                        nativeScrollRevision: nativeScrollRevision,
                        isFollowingLatest: isFollowingLatestContent,
                        onFollowEvent: { event in
                            if case .userScrollBegin = event {
                                findLanding = nil
                                didReaderScroll = true
                                isPlacingRestoredReader = false
                                initialScrollAnchor = nil
                                scrollDestination = nil
                                scrollDestinationNeedsMount = false
                            }
                            onFollowEvent(event)
                            switch event {
                            case .reset, .userScrollBegin, .userScrollEnd,
                                 .contentScrolled(_, true, _, _), .contentScrolled(_, false, true, _):
                                onReaderMoved { scrollPositionController.readingAnchorRowID }
                            default: break
                            }
                        }
                    ) { metrics in
                        let nearTop = scrollPositionController.shouldPrefetchHistory()
                        if nearTop && historyCheckWasRefused {
                            historyCheckWasRefused = false
                            historyRecheckRevision += 1
                        }
                        isHistoryNearTop = nearTop
                        updateRowViewport(height: viewportFrame.height)
                        var reported = metrics
                        // Initial anchoring, reader navigation and width compensation are not a return to the live edge.
                        reported.permitsFollowChanges = metrics.isUserInteracting
                            || !(restoredReadingRowID != nil && !didRestoreReadingRow
                                 || scrollPositionController.isNavigating || scrollPositionController.isPreservingPosition
                                 || scrollPositionController.isUserInteracting)
                        onUpdateScrollMetrics(reported)
                        if reported.permitsFollowChanges && reported.didScrollWithoutGesture {
                            onReaderMoved { scrollPositionController.readingAnchorRowID }
                        }
                    }

                    ChatVerticalScrollAxisGuard()
                    ChatMessageMenuHost(registry: menuRegistry)
                }
                .accessibilityHidden(true)
            }
        }
    }

    private func windowedTranscriptRows(viewportFrame: CGRect) -> some View {
        let ids = displayedTranscriptMessages.map { Self.containerID(for: $0.renderID) }
        let unreadRowID = unreadRuleRowID
        var pins = pinnedRowIDs
        if let target = scrollDestination?.id { pins.insert(target) }
        if let anchor = scrollPositionController.preservationAnchorRowID { pins.insert(anchor) }
        let elements = rowCache.elements(ids: ids, top: rowViewportTop - rowOriginY,
                                         viewportHeight: viewportFrame.height,
                                         spacing: transcriptMessageSpacing, pinned: pins,
                                         freezesWindow: isAdmittingHistory)
        return VStack(spacing: transcriptMessageSpacing) {
            ForEach(elements) { element in
                VStack(spacing: 0) {
                    switch element {
                    case let .row(index, id):
                        ChatTranscriptRow(rowID: id, positionController: scrollPositionController,
                                          cache: rowCache,
                                          priority: rowCache.realizationPriority(at: index, top: rowViewportTop - rowOriginY,
                                                                                 viewportHeight: viewportFrame.height),
                                          isPinned: pins.contains(id), isTail: index == ids.count - 1,
                                          allowsRealization: !isAdmittingHistory,
                                          willRealize: preserveReaderForRealization) {
                            transcriptRow(displayedTranscriptMessages[index], index: index,
                                          showsUnreadRule: displayedTranscriptMessages[index].renderID == unreadRowID)
                        }
                    case let .gap(_, _, height):
                        Color.clear.frame(height: max(0, height))
                            .allowsHitTesting(false).accessibilityHidden(true)
                    }
                }
                .id(element.id)
            }
        }
        .onGeometryChange(for: CGFloat.self, of: { [transcriptContentID] in $0.frame(in: .named(transcriptContentID)).minY }) {
            rowOriginY = $0
        }
    }

    private func updateRowViewport(height: CGFloat) {
        guard !isAdmittingHistory, let top = scrollPositionController.viewportTop else { return }
        if abs(top - rowViewportTop) >= max(100, height / 2) { rowViewportTop = top }
    }

    private func transcriptRow(_ transcriptMessage: TranscriptMessage, index: Int, showsUnreadRule: Bool) -> some View {
        positionAnchoredRow(VStack(spacing: transcriptMessageSpacing) {
            if showsUnreadRule { TranscriptUnreadRule() }

            // Scope live-streaming state to the row that actually displays it.
            // Non-anchor / non-streaming rows receive stable empty/nil values so
            // their inputs don't change on every ~16ms flush; combined with the
            // `.equatable()` wrapper below, SwiftUI then skips re-evaluating their
            // (markdown-heavy) bodies while a response streams in.
            let activityAnchorIDs = transcriptMessage.assistantSegments.map(\.anchorID)
            let isReasoningAnchor = reasoningAnchorMessageID.map(activityAnchorIDs.contains) ?? false
            let isToolCallAnchor = toolCallAnchorMessageID.map(activityAnchorIDs.contains) ?? false
            let isStreamingRow = streamingAssistantMessageID != nil
                && transcriptMessage.message.messageId == streamingAssistantMessageID
            let isSyntheticSteeringNeighbor = transcriptMessage.message.activityScene == nil && (
                (index > 0 && displayedTranscriptMessages[index - 1].message.isLocalSteeringHint)
                || (index + 1 < displayedTranscriptMessages.count && displayedTranscriptMessages[index + 1].message.isLocalSteeringHint)
            )

            let row = ChatTranscriptMessageBlock(
                transcriptMessage: transcriptMessage,
                transcriptBlockSpacing: transcriptBlockSpacing,
                showsThinkingAndToolCards: showsThinkingAndToolCards,
                archivedActivityRows: activityAnchorIDs.flatMap(archivedActivityRowsForAnchor),
                earlierSceneRows: earlierSceneRowsForTurn(transcriptMessage),
                earlierSceneRowsLoadState: earlierSceneRowsLoadStateForTurn(transcriptMessage),
                liveActivityRows: (isReasoningAnchor || isToolCallAnchor || isStreamingRow) ? liveActivityRows : [],
                streamingAssistantMessageID: isStreamingRow ? streamingAssistantMessageID : nil,
                liveTokensPerSecond: isStreamingRow ? liveTokensPerSecond : nil,
                localAttachmentPreviews: localAttachmentPreviews[transcriptMessage.message.id],
                listeningMessageID: listeningMessageID,
                isViewingCachedData: isViewingCachedData,
                isSessionReadOnly: isSessionReadOnly,
                canBranch: canBranch,
                hasActiveStream: activeStreamID != nil,
                isRegeneratingMessage: isRegeneratingMessage,
                isEditingMessage: isEditingMessage,
                isForkingMessage: isForkingMessage,
                disablesHistoryActions: isSyntheticSteeringNeighbor,
                showsGitRecap: turnChangesSummary != nil && index == displayedTranscriptMessages.count - 1,
                loadAttachmentImage: loadAttachmentImage,
                loadAttachmentData: loadAttachmentData,
                loadTranscriptMediaImage: loadTranscriptMediaImage,
                loadTranscriptMediaData: loadTranscriptMediaData,
                transcriptMediaCacheNamespace: transcriptMediaCacheNamespace,
                actionContext: actionContext,
                shouldRenderMessageRow: shouldRenderMessageRow,
                onPreviewAttachment: onPreviewAttachment,
                onPreviewTranscriptMedia: onPreviewTranscriptMedia,
                onToggleListening: onToggleListening,
                onSelectText: onSelectText,
                onRegenerate: onRegenerate,
                onEdit: onEdit,
                onFork: onFork,
                onCopy: onCopy,
                onLoadEarlierSceneRows: { onLoadEarlierSceneRows(transcriptMessage) },
                findMatch: find?.match.flatMap { transcriptMessage.shows(rowKey: $0.messageId) ? $0 : nil }
            )
            .equatable()

            row
                .background {
                    if searchLandingRowID == Self.containerID(for: transcriptMessage.renderID) {
                        Color.accentColor.opacity(showsSearchLandingCue ? 0.12 : 0)
                    }
                }

            if index == displayedTranscriptMessages.count - 1 { transcriptTailContent }
        }, id: Self.containerID(for: transcriptMessage.renderID))
    }

    nonisolated static let emptyContainerID = "chat-bottom-anchor"

    nonisolated static func containerID(for renderID: String) -> String { "transcript-container:\(renderID)" }

    @ViewBuilder
    private var transcriptTailContent: some View {
        transcriptLooseBlocks
        liveResponseBlocks
        turnChangesCard
        inlineCommitButton
        Color.clear.frame(height: 1).allowsHitTesting(false)
    }

    /// Opens the chat this one was branched from through the session deep link (TAL-454), so an offline tap
    /// opens it from the cached chat list when it is there.
    private func branchedFromButton(_ link: SessionBranchLink) -> some View {
        let label = String(localized: "Branched from \(link.title)")
        return Button {
            if let url = TalariaDeepLink.sessionURL(sessionID: link.sessionId) { openURL(url) }
        } label: {
            Label(label, systemImage: "arrow.triangle.branch")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
        }
        .buttonStyle(.chatTactile(.capsule))
        .frame(maxWidth: .infinity)
        .accessibilityLabel(label)
    }

    private var transcriptHorizontalPadding: CGFloat {
        dynamicTypeSize.isAccessibilitySize ? 20 : 16
    }

    private func transcriptContentWidth(for viewportWidth: CGFloat) -> CGFloat {
        let columnWidth = min(viewportWidth, AdaptiveReadableContentWidth.chat)
        return max(0, columnWidth - (transcriptHorizontalPadding * 2))
    }

    /// The history sentinel's live check. A refusal means the near-top report it acted on is stale. If
    /// the reader returns before the next coalesced scroll report, that report repeats "near top" and
    /// fires no load, so the next near-top report after a refusal asks the sentinel to check again. A
    /// count, not a cleared flag: a loaded runner can drop the render that showed the flag cleared.
    private func canPrefetchHistory() -> Bool {
        let canPrefetch = find == nil && scrollPositionController.shouldPrefetchHistory()
        if !canPrefetch { historyCheckWasRefused = true }
        return canPrefetch
    }

    private func preserveReaderForRealization() {
        guard !isFollowingLatestContent || scrollPositionController.isUserInteracting else { return }
        _ = scrollPositionController.preserveReaderForRealization(isFollowingLatest: isFollowingLatestContent)
        if scrollPositionController.isPreservingPosition, !isAdmittingHistory {
            pinnedRowIDs = scrollPositionController.realizedRowsNearViewport
            if let id = scrollPositionController.preservationAnchorRowID { pinnedRowIDs.insert(id) }
        }
    }

    private func releaseUnownedRowPins() {
        guard !isAdmittingHistory, !scrollPositionController.isPreservingPosition else { return }
        pinnedRowIDs.removeAll()
    }

    @discardableResult
    private func loadOlderMessagesPreservingPosition(proxy: ScrollViewProxy) async -> Bool {
        let trace = DisplayPhaseOperation(.loadEarlier)
        let rowsBefore = displayedTranscriptMessages.count
        var renderID: String?
        var capturedExactPosition = false
        var didPrepend = false
        defer {
            // Read UIKit's compensated coordinate before allowing a new window.
            if let top = scrollPositionController.viewportTop { rowViewportTop = top }
            isAdmittingHistory = false
            releaseUnownedRowPins()
            // A refused or failed page shows nothing new.
            if didPrepend { trace.markReady(.server, rows: rowsBefore) } else { trace.cancel(.cancelled) }
        }
        // A fling can keep moving while the page is in flight; snapshot immediately before the prepend.
        let didLoad = await onLoadOlderMessages {
            isAdmittingHistory = true
            renderID = scrollPositionController.readingAnchorRowID ?? displayedTranscriptMessages.first.map { Self.containerID(for: $0.renderID) }
            let nearReader = scrollPositionController.realizedRowsNearViewport
            historyLayoutRevision += 1
            capturedExactPosition = scrollPositionController.capture(anchorRowID: renderID, contentRevision: historyLayoutRevision)
                && scrollPositionController.restoreAfterPrepend(whileInteracting: true)
            pinnedRowIDs = nearReader
            if let renderID { pinnedRowIDs.insert(renderID) }
        }
        guard didLoad else {
            scrollPositionController.cancelPreservation()
            return false
        }
        didPrepend = true

        if capturedExactPosition {
            await scrollPositionController.waitForPrependLayout()
            return true
        }

        guard let renderID else { return true }

        await scrollPositionController.waitForPrependLayout()
        proxy.scrollTo(renderID, anchor: .top)
        return true
    }

    @ViewBuilder
    private var transcriptLooseBlocks: some View {
        reasoningBlocks(anchorMessageID: nil)
        toolCallGroups(anchorMessageID: nil)
    }

    @ViewBuilder
    private var liveResponseBlocks: some View {
        if activeStreamID != nil {
            if showsThinkingAndToolCards {
                if hasLiveReasoningText,
                   !hasDisplayedTranscriptMessage(anchorID: reasoningAnchorMessageID) {
                    let disclosureKey = liveActivityRows.lazy.compactMap(\.disclosureKey).first
                    ReasoningBlockView(
                        text: liveReasoningText,
                        isActive: true,
                        stateID: disclosureKey ?? streamingAssistantMessageID ?? "live",
                        sharesStateAcrossRows: disclosureKey != nil
                    )
                }

                if !liveToolCalls.isEmpty,
                   !hasDisplayedTranscriptMessage(anchorID: toolCallAnchorMessageID) {
                    ToolActivityGroupView(
                        group: ToolCallGroup.live(
                            anchorMessageID: toolCallAnchorMessageID,
                            toolCalls: liveToolCalls
                        ),
                        isLive: true
                    )
                }
            }
        } else if showsRunStateCheck {
            RunStatusChip(ChatActiveRunStatusPresentation(kind: .checking), agentName: assistantName)
                .frame(maxWidth: .infinity, alignment: .leading)
                .transition(ChatMotion.bottomOverlayTransition(reduceMotion: reduceMotion))
        }
    }

    @ViewBuilder
    private var turnChangesCard: some View {
        if let summary = turnChangesSummary {
            GitTurnChangesCard(
                summary: summary,
                onOpenAll: onOpenTurnDiff,
                onOpenFile: onOpenTurnFileDiff
            )
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private var inlineCommitButton: some View {
        if let context = inlineCommitContext {
            GitInlineCommitButton(
                runningPhase: context.runningPhase,
                isDisabled: context.isDisabled,
                action: onInlineCommit
            )
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 2)
        }
    }

    private var hasLiveReasoningText: Bool {
        !liveReasoningText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func hasDisplayedTranscriptMessage(anchorID: String?) -> Bool {
        guard let anchorID else { return false }

        return displayedTranscriptMessages.contains { $0.anchorID == anchorID }
    }

    @ViewBuilder
    private func reasoningBlocks(anchorMessageID: String?) -> some View {
        if showsThinkingAndToolCards {
            ForEach(reasoningGroupsForAnchor(anchorMessageID)) { group in
                ReasoningBlockView(text: group.text, titles: group.titles, stateID: group.id)
            }
        }
    }

    @ViewBuilder
    private func toolCallGroups(anchorMessageID: String?) -> some View {
        if showsThinkingAndToolCards {
            ForEach(completedToolCallGroupsForAnchor(anchorMessageID)) { group in
                ToolActivityGroupView(group: group)
            }
        }
    }
}

/// Runs `onFire` each time the stream's scroll trigger bumps, which happens once per streamed tick and only to follow.
private struct StreamingFollowTrigger: View {
    let trigger: () -> Int
    let onFire: () -> Void

    var body: some View {
        Color.clear
            .accessibilityHidden(true)
            .onChange(of: trigger()) { onFire() }
    }
}
