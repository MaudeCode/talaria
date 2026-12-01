import SwiftUI
import TalariaKit

struct ChatTranscriptMessageBlock: View, Equatable {
    @Environment(\.chatShowsReasoning) private var showsReasoning
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.chatDisclosureToggled) private var chatDisclosureToggled
    @ChatRetainedState("completed-activity") private var expandedCompletedActivityIDs = Set<String>()

    let transcriptMessage: TranscriptMessage
    let transcriptBlockSpacing: CGFloat
    let showsThinkingAndToolCards: Bool
    let archivedActivityRows: [AssistantActivityRow]
    let earlierSceneRows: [AssistantActivitySceneRow]
    let earlierSceneRowsLoadState: ChatViewModel.EarlierSceneRowsLoadState
    let liveActivityRows: [AssistantActivityRow]
    let streamingAssistantMessageID: String?
    let liveTokensPerSecond: Double?
    let localAttachmentPreviews: [String: Data]?
    let listeningMessageID: String?
    let isViewingCachedData: Bool
    let isSessionReadOnly: Bool
    let canBranch: Bool
    let hasActiveStream: Bool
    let isRegeneratingMessage: Bool
    let isEditingMessage: Bool
    let isForkingMessage: Bool
    let disablesHistoryActions: Bool
    /// TAL-2339: the git recap card shows under this turn, so its reply's summary leaves out the file count.
    let showsGitRecap: Bool
    let loadAttachmentImage: @MainActor (String) async -> Data?
    let loadAttachmentData: @MainActor (String) async -> Data?
    let loadTranscriptMediaImage: @MainActor (TranscriptMediaReference) async -> Data?
    let loadTranscriptMediaData: @MainActor (TranscriptMediaReference) async -> Data?
    let transcriptMediaCacheNamespace: String
    let actionContext: (ChatMessage, Int) -> MessageActionContext?
    let shouldRenderMessageRow: (ChatMessage) -> Bool
    let onPreviewAttachment: (MessageAttachment, Data?) -> Void
    let onPreviewTranscriptMedia: @MainActor (TranscriptMediaReference) -> Void
    let onToggleListening: (MessageActionContext) -> Void
    let onSelectText: (MessageActionContext) -> Void
    let onRegenerate: (MessageActionContext) -> Void
    let onEdit: (MessageActionContext) -> Void
    let onFork: (MessageActionContext) -> Void
    let onCopy: (MessageActionContext) -> Void
    let onLoadEarlierSceneRows: () -> Void
    var findMatch: SessionFindResponse.Match? = nil

    // Equality over the value inputs only. The closures are pure functions of
    // these values (e.g. `actionContext` is fully determined by
    // `transcriptMessage`), so two blocks that compare equal render identically.
    // This lets `.equatable()` skip re-evaluating rows whose data is unchanged
    // even though their closure props are recreated on every parent body pass.
    nonisolated static func == (lhs: ChatTranscriptMessageBlock, rhs: ChatTranscriptMessageBlock) -> Bool {
        lhs.transcriptMessage == rhs.transcriptMessage &&
            lhs.transcriptBlockSpacing == rhs.transcriptBlockSpacing &&
            lhs.showsThinkingAndToolCards == rhs.showsThinkingAndToolCards &&
            lhs.archivedActivityRows == rhs.archivedActivityRows &&
            lhs.earlierSceneRows == rhs.earlierSceneRows &&
            lhs.earlierSceneRowsLoadState == rhs.earlierSceneRowsLoadState &&
            lhs.liveActivityRows == rhs.liveActivityRows &&
            lhs.streamingAssistantMessageID == rhs.streamingAssistantMessageID &&
            lhs.liveTokensPerSecond == rhs.liveTokensPerSecond &&
            lhs.localAttachmentPreviews == rhs.localAttachmentPreviews &&
            lhs.listeningMessageID == rhs.listeningMessageID &&
            lhs.isViewingCachedData == rhs.isViewingCachedData &&
            lhs.isSessionReadOnly == rhs.isSessionReadOnly &&
            lhs.canBranch == rhs.canBranch &&
            lhs.hasActiveStream == rhs.hasActiveStream &&
            lhs.isRegeneratingMessage == rhs.isRegeneratingMessage &&
            lhs.isEditingMessage == rhs.isEditingMessage &&
            lhs.isForkingMessage == rhs.isForkingMessage &&
            lhs.disablesHistoryActions == rhs.disablesHistoryActions &&
            lhs.showsGitRecap == rhs.showsGitRecap &&
            lhs.transcriptMediaCacheNamespace == rhs.transcriptMediaCacheNamespace &&
            lhs.findMatch == rhs.findMatch
    }

    var body: some View {
        VStack(alignment: .leading, spacing: transcriptBlockSpacing) {
            if transcriptMessage.message.role == "assistant", !activityRows.isEmpty {
                // Only the server's scene folds work under "Worked"; without one the turn is live (or just ended) and
                // its work stays open until the scene arrives.
                if let turn = CompletedAssistantTurn(rows: activityRows) {
                    if turn.hasSteering {
                        steeredTurn(turn, folds: layout.foldsWork)
                        outcomeRow
                    } else if layout.foldsWork {
                        // Renders the outcome between the work and the final answer.
                        completedTurn(turn)
                    } else {
                        activityTimeline(turn.segments, activeSegmentID: layout.isLive ? turn.segments.last?.id : nil,
                                         finalAnswerID: turn.finalAnswerSegmentID)
                    }
                } else {
                    outcomeRow
                    ForEach(Array(activityRows.enumerated()), id: \.element.id) { index, row in
                        activityItem(row, at: index)
                    }
                }
            } else {
                // A scene with no rows and no answer still carries the server's outcome.
                outcomeRow
                messageRow(transcriptMessage.message, canHighlight: true, showsReactionMenu: true)
            }
            let reactions = transcriptMessage.reactionViews
            ForEach(Array(reactions.enumerated()), id: \.element.rowId) { index, view in
                ChatMessageReactionControls(reaction: view, position: reactions.count > 1 ? index + 1 : nil)
                    .frame(maxWidth: .infinity, alignment: transcriptMessage.message.role == "user" ? .trailing : .leading)
            }
        }
    }

    /// Long turns arrive as a tail preview; this pages the earlier rows in, like Web's "Show earlier steps". TAL-1961: it reads
    /// as an activity row (untinted, the same icon slot, title and height), without a chevron since it loads rather than discloses.
    @ViewBuilder
    private var earlierStepsButton: some View {
        let remaining = (transcriptMessage.message.activityScene?.activityRowsOffset ?? 0) - earlierSceneRows.count
        if remaining > 0 {
            // Web's `ActivityHistory` wording: "Loading…" while the page is read, "Retry" once it failed. TAL-1975.
            let title = switch earlierSceneRowsLoadState {
            case .idle: String(localized: "Earlier steps (\(remaining))")
            case .loading: String(localized: "Loading…")
            case .failed: String(localized: "Retry")
            }
            Button(action: onLoadEarlierSceneRows) {
                HStack(spacing: 8) {
                    ToolActivityIcon(name: "arrow.up")
                        .foregroundStyle(.secondary)
                        .frame(width: 16, height: 16)

                    Text(title)
                        .font(AppFont.callout())
                        .foregroundStyle(.secondary)

                    Spacer(minLength: 4)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(earlierSceneRowsLoadState == .loading)
            .accessibilityLabel(title)
            .accessibilityIdentifier("transcript-earlier-steps")
        }
    }

    /// The server's outcome for this turn, in its localized wording, when it is not an ordinary completion.
    @ViewBuilder
    private var outcomeRow: some View {
        if let outcome = AssistantTurnOutcome.label(for: transcriptMessage.message.activityScene?.terminalState) {
            Text(outcome)
                .font(AppFont.body())
                .foregroundStyle(.secondary)
        }
    }

    private var layout: AssistantTurnLayout {
        AssistantTurnLayout(
            message: transcriptMessage.message,
            liveRows: liveActivityRows,
            archivedRows: archivedActivityRows,
            earlierSceneRows: earlierSceneRows,
            showsReasoning: showsReasoning
        )
    }

    private var activityRows: [AssistantActivityRow] { layout.rows }

    @ViewBuilder
    private func completedTurn(_ turn: CompletedAssistantTurn) -> some View {
        let disclosureID = "worked:\(transcriptMessage.anchorID)"
        // The server picks the initial state; a tap flips it relative to that default.
        let expandedByDefault = transcriptMessage.message.activityScene?.expandedByDefault ?? false
        let isExpanded = expandedCompletedActivityIDs.contains(disclosureID) != expandedByDefault
        let title = AssistantTurnSummary.title(duration: transcriptMessage.message.turnDuration)

        workedDisclosureHeader(disclosureID: disclosureID, title: title, isExpanded: isExpanded)

        if isExpanded {
            earlierStepsButton
            activityTimeline(turn.workSegments, activeSegmentID: nil)
                .transition(ChatMotion.disclosureTransition(reduceMotion: reduceMotion))
        }

        outcomeRow

        if !turn.finalAnswer.isEmpty {
            messageRow(finalAnswerMessage(for: turn), isStreaming: false, canHighlight: true, showsReactionMenu: true)
        }
    }

    @ViewBuilder
    private func steeredTurn(_ turn: CompletedAssistantTurn, folds: Bool) -> some View {
        let durations = turn.phaseDurations(
            totalDuration: transcriptMessage.message.turnDuration,
            finalPhaseDuration: transcriptMessage.message.activityScene?.finalPhaseDuration
        )

        // Paged rows are the earliest work, so they land ahead of the first phase.
        earlierStepsButton
        ForEach(Array(turn.phases.enumerated()), id: \.element.id) { index, phase in
            if !phase.workRows.isEmpty {
                if !folds {
                    ForEach(Array(phase.workRows.enumerated()), id: \.element.id) { rowIndex, row in
                        activityItem(
                            row,
                            at: rowIndex,
                            includesAttachments: false,
                            includesTurnMetrics: false,
                            isActive: ownsActiveStream && index == turn.phases.count - 1
                        )
                    }
                } else {
                    workedPhase(
                        phase,
                        duration: durations.indices.contains(index) ? durations[index] : nil
                    )
                }
            }

            if let steering = phase.steeringAfter {
                messageRow(ChatMessage(
                    role: "user",
                    content: steering.text,
                    timestamp: steering.submittedAt,
                    messageId: steering.id,
                    name: SteeringHintState.consumed.rawValue,
                    talariaActivity: steering.talariaActivity
                ))
            }
        }

        if !turn.finalAnswer.isEmpty {
            messageRow(finalAnswerMessage(for: turn), isStreaming: false, canHighlight: true, showsReactionMenu: true)
        }
    }

    @ViewBuilder
    private func workedPhase(_ phase: CompletedAssistantTurn.Phase, duration: Double?) -> some View {
        let disclosureID = "worked:\(transcriptMessage.anchorID):\(phase.id)"
        // Steered phases start from the server's default too; a tap flips relative to it.
        let expandedByDefault = transcriptMessage.message.activityScene?.expandedByDefault ?? false
        let isExpanded = expandedCompletedActivityIDs.contains(disclosureID) != expandedByDefault
        let title = AssistantTurnSummary.title(duration: duration)

        workedDisclosureHeader(disclosureID: disclosureID, title: title, isExpanded: isExpanded)

        if isExpanded {
            ForEach(Array(phase.workRows.enumerated()), id: \.element.id) { index, row in
                activityItem(
                    row,
                    at: index,
                    includesAttachments: false,
                    includesTurnMetrics: false,
                    isActive: false
                )
            }
            .transition(ChatMotion.disclosureTransition(reduceMotion: reduceMotion))
        }
    }

    private func workedDisclosureHeader(
        disclosureID: String,
        title: String,
        isExpanded: Bool
    ) -> some View {
        Button {
            chatDisclosureToggled()
            withAnimation(ChatMotion.disclosure(reduceMotion: reduceMotion)) {
                // Membership records a flip from the default, so toggling always flips it.
                if expandedCompletedActivityIDs.contains(disclosureID) {
                    expandedCompletedActivityIDs.remove(disclosureID)
                } else {
                    expandedCompletedActivityIDs.insert(disclosureID)
                }
            }
        } label: {
            HStack(spacing: 8) {
                Text(title)
                    .font(AppFont.body())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 4)

                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .rotationEffect(.degrees(isExpanded ? 90 : 0))
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .bottom) {
            Divider().opacity(0.35)
        }
        .accessibilityLabel(title)
        .accessibilityHint(isExpanded ? "Double tap to collapse work." : "Double tap to expand work.")
    }

    @ViewBuilder
    private func activityTimeline(
        _ segments: [CompletedAssistantTurn.Segment],
        activeSegmentID: String?,
        finalAnswerID: String? = nil
    ) -> some View {
        VStack(alignment: .leading, spacing: transcriptBlockSpacing) {
            ForEach(segments) { segment in
                switch segment.content {
                case .activity(let rows):
                    let visibleRows = rows.filter(isVisibleWorkRow)
                    if !visibleRows.isEmpty {
                        let isActive = activeSegmentID == segment.id
                        if AssistantActivityGroupPolicy.requiresGroup(for: visibleRows) {
                            let disclosureID = "\(activeSegmentID == nil ? "completed" : "live"):\(segment.id)"
                            let isExpanded = expandedCompletedActivityIDs.contains(disclosureID)
                            let title = AssistantActivityHeaderSummary.title(for: visibleRows, isActive: isActive)
                            let titles = AssistantActivityHeaderSummary.titles(for: visibleRows, isActive: isActive)
                            VStack(alignment: .leading, spacing: 0) {
                                Button {
                                    chatDisclosureToggled()
                                    withAnimation(ChatMotion.disclosure(reduceMotion: reduceMotion)) {
                                        if isExpanded {
                                            expandedCompletedActivityIDs.remove(disclosureID)
                                        } else {
                                            expandedCompletedActivityIDs.insert(disclosureID)
                                        }
                                    }
                                } label: {
                                    HStack(spacing: 8) {
                                        ToolActivityIcon(name: activityIcon(for: visibleRows))
                                            .foregroundStyle(.secondary)
                                            .frame(width: 16, height: 16)

                                        RotatingActivityTitle(
                                            fallback: title,
                                            titles: titles,
                                            isActive: isActive
                                        )
                                        .font(AppFont.callout())
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                        .multilineTextAlignment(.leading)

                                        Spacer(minLength: 4)

                                        Image(systemName: "chevron.right")
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(.secondary)
                                            .rotationEffect(.degrees(isExpanded ? 90 : 0))
                                    }
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(String(localized: "\(isActive ? "Active" : "Completed") activity, \(titles.last ?? title)"))
                                .accessibilityHint(isExpanded ? "Double tap to collapse work." : "Double tap to expand work.")

                                if isExpanded {
                                    ForEach(Array(visibleRows.enumerated()), id: \.element.id) { index, row in
                                        activityItem(
                                            row,
                                            at: index,
                                            includesAttachments: false,
                                            includesTurnMetrics: false,
                                            isActive: isActive && index == visibleRows.count - 1
                                        )
                                    }
                                    .transition(ChatMotion.disclosureTransition(reduceMotion: reduceMotion))
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        } else if let row = visibleRows.first {
                            activityItem(
                                row,
                                at: 0,
                                includesAttachments: false,
                                includesTurnMetrics: false,
                                isActive: isActive
                            )
                        }
                    }
                case .prose(let text):
                    messageRow(
                        activityMessage(
                            text: text,
                            display: segment.display,
                            includesAttachments: false,
                            includesTurnMetrics: false
                        ),
                        isStreaming: activeSegmentID == segment.id,
                        canHighlight: finalAnswerID == segment.id,
                        showsReactionMenu: finalAnswerID == segment.id
                    )
                case .steering(let steering):
                    messageRow(ChatMessage(
                        role: "user",
                        content: steering.text,
                        timestamp: steering.submittedAt,
                        messageId: steering.id,
                        name: SteeringHintState.consumed.rawValue,
                        talariaActivity: steering.talariaActivity
                    ))
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func activityItem(
        _ row: AssistantActivityRow,
        at index: Int,
        includesAttachments: Bool? = nil,
        includesTurnMetrics: Bool? = nil,
        isActive: Bool? = nil
    ) -> some View {
        switch row.content {
        case .prose(let text):
            messageRow(
                activityMessage(
                    text: text,
                    display: row.display,
                    includesAttachments: includesAttachments ?? (index == firstProseIndex),
                    includesTurnMetrics: includesTurnMetrics ?? (index == lastProseIndex)
                ),
                isStreaming: layout.isLive ? index == lastProseIndex : nil,
                canHighlight: row.isFinalAnswer,
                showsReactionMenu: row.isFinalAnswer
            )
        case .reasoning(let reasoning):
            if showsThinkingAndToolCards {
                ReasoningBlockView(
                    text: reasoning.text,
                    titles: reasoning.titles,
                    isActive: isActive ?? (layout.isLive && index == activityRows.count - 1),
                    stateID: row.disclosureStateID,
                    sharesStateAcrossRows: row.disclosureKey != nil
                )
            }
        case .tools(let toolCalls):
            if showsThinkingAndToolCards {
                ToolActivityGroupView(group: ToolCallGroup(
                    id: row.id,
                    anchorMessageID: transcriptMessage.anchorID,
                    toolCalls: toolCalls
                ), isLive: layout.isLive)
            }
        case .steering:
            EmptyView()
        }
    }

    private func isVisibleWorkRow(_ row: AssistantActivityRow) -> Bool {
        switch row.content {
        case .prose:
            true
        case .reasoning, .tools:
            showsThinkingAndToolCards
        case .steering:
            true
        }
    }

    private func activityIcon(for rows: [AssistantActivityRow]) -> String {
        let tools = rows.flatMap(\.toolCalls)
        return tools.isEmpty ? "brain" : AssistantActivitySummary.icon(for: tools)
    }

    @ViewBuilder
    private func messageRow(_ message: ChatMessage, isStreaming: Bool? = nil, canHighlight: Bool = false,
                            showsReactionMenu: Bool = false) -> some View {
        if shouldRenderMessageRow(message) {
            ChatTranscriptMessageRow(
                message: message,
                visibleIndex: transcriptMessage.loadedIndex,
                actionContext: actionContext(message, transcriptMessage.loadedIndex),
                localAttachmentPreviews: localAttachmentPreviews,
                listeningMessageID: listeningMessageID,
                isViewingCachedData: isViewingCachedData,
                isSessionReadOnly: isSessionReadOnly,
                canBranch: canBranch,
                hasActiveStream: hasActiveStream,
                isStreaming: isStreaming ?? ChatTranscriptDisplaySettings.shouldUseStreamingBubbleRendering(
                    hasActiveStream: hasActiveStream,
                    messageRole: message.role,
                    messageID: message.messageId,
                    streamingAssistantMessageID: streamingAssistantMessageID
                ),
                liveTokensPerSecond: isStreaming == false ? nil : liveTokensPerSecond,
                isRegeneratingMessage: isRegeneratingMessage,
                isEditingMessage: isEditingMessage,
                isForkingMessage: isForkingMessage,
                disablesHistoryActions: disablesHistoryActions || disablesSyntheticSteeringHistoryActions,
                loadAttachmentImage: loadAttachmentImage,
                loadAttachmentData: loadAttachmentData,
                loadTranscriptMediaImage: loadTranscriptMediaImage,
                loadTranscriptMediaData: loadTranscriptMediaData,
                transcriptMediaCacheNamespace: transcriptMediaCacheNamespace,
                onPreviewAttachment: onPreviewAttachment,
                onPreviewTranscriptMedia: onPreviewTranscriptMedia,
                onToggleListening: onToggleListening,
                onSelectText: onSelectText,
                onRegenerate: onRegenerate,
                onEdit: onEdit,
                onFork: onFork,
                onCopy: onCopy,
                reactionMenu: showsReactionMenu ? transcriptMessage.message.reactionView : nil
            )
            .environment(\.chatFindMatch, canHighlight ? findMatch : nil)
        }
    }

    private var ownsActiveStream: Bool {
        transcriptMessage.ownsActiveStream(
            hasLiveActivity: layout.isLive,
            streamingAssistantMessageID: streamingAssistantMessageID
        )
    }

    private var disablesSyntheticSteeringHistoryActions: Bool {
        guard transcriptMessage.message.activityScene == nil else { return false }
        return activityRows.contains { row in
            if case .steering = row.content { return true }
            return false
        }
    }

    private var firstProseIndex: Int? {
        activityRows.firstIndex { row in
            if case .prose = row.content { return true }
            return false
        }
    }

    private var lastProseIndex: Int? {
        activityRows.lastIndex { row in
            if case .prose = row.content { return true }
            return false
        }
    }

    /// The turn's final answer as a message row. When it is the scene's own final answer it carries the server's collapsed
    /// excerpt (TAL-456) and the row's link preview (TAL-2504).
    private func finalAnswerMessage(for turn: CompletedAssistantTurn) -> ChatMessage {
        let message = transcriptMessage.message
        let isScenesOwn = message.activityScene.map { $0.finalAnswer == turn.finalAnswer } ?? false
        return activityMessage(
            text: turn.finalAnswer,
            display: turn.finalAnswerDisplay,
            includesAttachments: true,
            includesTurnMetrics: true,
            displayExcerpt: isScenesOwn ? message.activityScene?.finalAnswerExcerpt : nil,
            linkPreviewURL: isScenesOwn ? message.linkPreviewURL : nil
        )
    }

    private func activityMessage(
        text: String,
        display: TranscriptDisplayBody? = nil,
        includesAttachments: Bool,
        includesTurnMetrics: Bool,
        displayExcerpt: String? = nil,
        linkPreviewURL: URL? = nil
    ) -> ChatMessage {
        let message = transcriptMessage.message
        return ChatMessage(
            role: message.role,
            content: text,
            timestamp: includesTurnMetrics ? message.timestamp : nil,
            messageId: message.messageId,
            name: message.name,
            toolCallId: message.toolCallId,
            toolUseId: message.toolUseId,
            attachments: includesAttachments ? message.attachments : nil,
            turnDuration: includesTurnMetrics ? message.turnDuration : nil,
            turnTps: includesTurnMetrics ? message.turnTps : nil,
            turnUsage: includesTurnMetrics ? message.turnUsage : nil,
            turnSummary: includesTurnMetrics ? AssistantTurnSummary.shownParts(message.turnSummary, besideGitRecap: showsGitRecap) : nil,
            turnId: message.turnId,
            steer: message.steer,
            displayExcerpt: displayExcerpt,
            linkPreviewURL: linkPreviewURL,
            displayBody: display
        )
    }
}
