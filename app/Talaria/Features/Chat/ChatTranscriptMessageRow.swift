import SwiftUI
import TalariaKit

extension EnvironmentValues {
    @Entry var chatReactionModel: ChatViewModel?
    @Entry var chatReact: ChatEnvironmentAction<ChatViewModel.ReactionIntent, Void>?
}

struct ChatTranscriptMessageRow: View {
    let message: ChatMessage
    let visibleIndex: Int
    let actionContext: MessageActionContext?
    let localAttachmentPreviews: [String: Data]?
    let listeningMessageID: String?
    let isViewingCachedData: Bool
    let isSessionReadOnly: Bool
    let canBranch: Bool
    let hasActiveStream: Bool
    let isStreaming: Bool
    let liveTokensPerSecond: Double?
    let isRegeneratingMessage: Bool
    let isEditingMessage: Bool
    let isForkingMessage: Bool
    let disablesHistoryActions: Bool
    let loadAttachmentImage: @MainActor (String) async -> Data?
    let loadAttachmentData: @MainActor (String) async -> Data?
    let loadTranscriptMediaImage: @MainActor (TranscriptMediaReference) async -> Data?
    let loadTranscriptMediaData: @MainActor (TranscriptMediaReference) async -> Data?
    let transcriptMediaCacheNamespace: String
    let onPreviewAttachment: (MessageAttachment, Data?) -> Void
    let onPreviewTranscriptMedia: @MainActor (TranscriptMediaReference) -> Void
    let onToggleListening: (MessageActionContext) -> Void
    let onSelectText: (MessageActionContext) -> Void
    let onRegenerate: (MessageActionContext) -> Void
    let onEdit: (MessageActionContext) -> Void
    let onFork: (MessageActionContext) -> Void
    let onCopy: (MessageActionContext) -> Void
    var reactionMenu: MessageReactionView? = nil

    @Environment(\.chatMessageMenuRegistry) private var menuRegistry
    @Environment(\.chatReactionModel) private var reactionModel
    @Environment(\.chatReact) private var react
    /// One store per row: its paragraphs fill in where their links landed, and
    /// the row's marker hands them to the long-press handler (TAL-49).
    @State private var linkRegions = ChatMessageLinkRegionStore()

    var body: some View {
#if DEBUG
        let _ = isStreaming ? () : ChatBodyEvaluationRecorder.record("settledRow")
#endif
        // Rows the server marked as compaction markers or mirrored deliveries
        // render as their own lines (as on Web), never as user bubbles — and
        // without bubble actions, which don't apply to system-emitted rows.
        if let activity = message.talariaActivity, message.backgroundUpdate == nil {
            MarkerMessageCardView(activity: activity, stateID: activity.id, messageID: message.messageId)
        } else if let markerKind = message.markerKind {
            // A scheduled task's stored content includes the Agent's instructions, which are only for Copy.
            let body = if case .scheduledTask = markerKind { message.markerBody } else { message.markerBody ?? message.content }
            MarkerMessageCardView(
                kind: markerKind, content: body, stateID: message.messageId ?? "index:\(visibleIndex)",
                excerpt: message.displayExcerpt, copyText: message.content
            )
        } else if let delivery = message.delivery {
            MarkerMessageCardView(delivery: delivery, excerpt: message.displayExcerpt, stateID: message.messageId ?? "index:\(visibleIndex)")
        } else if let actionContext {
            // The actions hang off the transcript's long press rather than a
            // bubble `contextMenu`: a press over a link opens the link's own
            // actions, and a press on prose opens the message menu at the press
            // point instead of lifting a snapshot of the whole bubble.
            let showsCopyButton = ChatMessageActionCatalog.showsCopyButton(for: actionContext, isStreaming: isStreaming)
            VStack(alignment: .leading, spacing: 0) {
                bubble
                    .environment(\.chatMessageLinkRegionStore, linkRegions)
                    .coordinateSpace(.named(ChatMessageInteraction.rowCoordinateSpace))
                    .background {
                        ChatMessageInteractionMarker(registry: menuRegistry) {
                            menuContent(for: actionContext)
                        }
                        .accessibilityHidden(true)
                    }
                    .accessibilityActions {
                        ForEach(actions(for: actionContext).filter { $0.isEnabled && !(showsCopyButton && $0.id == "copy") }) { action in
                            Button(action.title) { action.handler() }
                        }
                    }
                if showsCopyButton {
                    // A 44pt target that takes 24pt of the row, its symbol under the reply's first letter.
                    ChatCopyButton(actionContext.copyText) { onCopy(actionContext) }
                        .font(AppFont.footnote())
                        .foregroundStyle(.secondary)
                        .buttonStyle(.borderless)
                        .padding(.leading, -14)
                        .padding(.vertical, -10)
                }
            }
        } else {
            bubble
        }
    }

    @ViewBuilder
    private var bubble: some View {
        if let update = message.backgroundUpdate {
            BackgroundUpdateLinesView(update: update, message: message)
        } else {
            messageBubble
        }
    }

    private var messageBubble: some View {
        MessageBubbleView(
            message: message,
            loadAttachmentImage: loadAttachmentImage,
            loadAttachmentData: loadAttachmentData,
            loadTranscriptMediaImage: loadTranscriptMediaImage,
            loadTranscriptMediaData: loadTranscriptMediaData,
            transcriptMediaCacheNamespace: transcriptMediaCacheNamespace,
            localAttachmentPreviews: localAttachmentPreviews,
            onPreviewAttachment: onPreviewAttachment,
            onPreviewTranscriptMedia: onPreviewTranscriptMedia,
            isStreaming: isStreaming,
            liveTokensPerSecond: liveTokensPerSecond
        )
    }

    private func menuContent(for context: MessageActionContext) -> ChatMessageMenuContent {
        ChatMessageMenuContent(
            messageID: context.messageID,
            actions: actions(for: context),
            linkRegions: linkRegions.regions(),
            controlRegions: linkRegions.controlRegions()
        )
    }

    private func actions(for context: MessageActionContext) -> [ChatMessageAction] {
        let actions = ChatMessageActionCatalog.actions(
            context: context,
            state: ChatMessageActionState(
                listeningMessageID: listeningMessageID,
                isViewingCachedData: isViewingCachedData,
                isSessionReadOnly: isSessionReadOnly,
                hasActiveStream: hasActiveStream,
                isRegeneratingMessage: isRegeneratingMessage,
                isEditingMessage: isEditingMessage,
                isForkingMessage: isForkingMessage,
                disablesHistoryActions: disablesHistoryActions,
                canBranch: canBranch
            ),
            handlers: ChatMessageActionHandlers(
                onToggleListening: onToggleListening,
                onSelectText: onSelectText,
                onRegenerate: onRegenerate,
                onEdit: onEdit,
                onFork: onFork,
                onCopy: onCopy
            )
        )
        guard let reactionMenu, let reactionModel, let react else { return actions }
        return actions + reactionMenu.actions.compactMap { action in
            guard let intent = reactionModel.reactionIntent(for: reactionMenu, action: action) else { return nil }
            return ChatMessageAction(id: "reaction:\(action.emoji ?? "clear")", title: action.title,
                                     systemImage: action.symbol, isEnabled: true) { react(intent) }
        }
    }
}

struct ChatMessageReactionControls: View {
    @Environment(\.chatReactionModel) private var model
    @Environment(\.chatReact) private var react
    let reaction: MessageReactionView
    let position: Int?

    var body: some View {
        let state = model?.reactionState(for: reaction) ?? reaction.state
        let available = reaction.actions.compactMap { action in
            model?.reactionIntent(for: reaction, action: action).map { (action, $0) }
        }
        if !state.items.isEmpty || react != nil && !reaction.actions.isEmpty {
            HStack(spacing: 4) {
                ForEach(state.items) { item in
                    if let react, let (action, intent) = available.first(where: { $0.0.emoji == item.emoji }) {
                        Button { react(intent) } label: { chip(item) }
                            .buttonStyle(.plain)
                            .accessibilityLabel(action.title)
                            .accessibilityValue(item.count.formatted())
                            .accessibilityAddTraits(item.mine ? .isSelected : [])
                    } else {
                        chip(item)
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel(item.emoji)
                            .accessibilityValue(item.count.formatted())
                            .accessibilityAddTraits(item.mine ? .isSelected : [])
                    }
                }
                if let react, !reaction.actions.isEmpty {
                    Menu {
                        ForEach(available, id: \.0.id) { action, intent in
                            Button { react(intent) } label: { Label(action.title, systemImage: action.symbol) }
                        }
                    } label: {
                        Image(systemName: "face.smiling")
                            .font(AppFont.footnote())
                            .foregroundStyle(.secondary)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .disabled(available.isEmpty)
                    .accessibilityLabel(String(localized: "Message reactions"))
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(position.map { String(localized: "Reactions for message \($0)") } ?? String(localized: "Message reactions"))
            .accessibilityIdentifier("message-reactions-\(reaction.rowId)")
        }
    }

    private func chip(_ item: MessageReactionView.Item) -> some View {
        HStack(spacing: 4) {
            Text(item.emoji)
            Text(item.count, format: .number).monospacedDigit()
        }
        .font(AppFont.footnote())
        .foregroundStyle(item.mine ? Color.accentColor : Color.secondary)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(item.mine ? Color.accentColor.opacity(0.12) : Color.secondary.opacity(0.09), in: Capsule())
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
    }
}

private extension MessageReactionView.Action {
    var title: String {
        guard let emoji else { return String(localized: "Clear reaction") }
        return result.selected == nil ? String(localized: "Remove \(emoji) reaction") : String(localized: "Add \(emoji) reaction")
    }

    var symbol: String { result.selected == nil ? "minus.circle" : "face.smiling" }
}
