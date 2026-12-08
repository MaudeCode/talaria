import SwiftUI
import TalariaKit

/// A flat transcript row for a server marker, activity or delivery, using the transcript's shared disclosure line.
struct MarkerMessageCardView: View {
    let kind: ChatMarkerMessageKind?
    let content: String?
    let activity: TalariaActivity?
    let delivery: MessageDelivery?
    let excerpt: String?
    let copyText: String?
    let messageID: String?

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.chatOpenDecisionReview) private var openReview
    @ChatRetainedState("marker-expansion") private var isExpanded = false

    /// `stateID` names the row, so its expansion follows it, not its kind or position.
    init(kind: ChatMarkerMessageKind, content: String?, stateID: String, excerpt: String? = nil, copyText: String? = nil) {
        self.kind = kind
        self.content = content
        self.activity = nil
        self.delivery = nil
        self.excerpt = excerpt
        self.copyText = copyText
        self.messageID = nil
        _isExpanded = ChatRetainedState(wrappedValue: false, "marker-expansion:\(stateID)")
    }

    init(delivery: MessageDelivery, excerpt: String?, stateID: String) {
        self.kind = nil
        self.content = delivery.body
        self.activity = nil
        self.delivery = delivery
        self.excerpt = excerpt
        self.copyText = nil
        self.messageID = nil
        _isExpanded = ChatRetainedState(wrappedValue: false, "marker-expansion:\(stateID)")
    }

    init(activity: TalariaActivity, stateID: String, messageID: String? = nil) {
        self.kind = nil
        self.content = activity.details
        self.activity = activity
        self.delivery = nil
        self.excerpt = nil
        self.copyText = nil
        self.messageID = messageID
        _isExpanded = ChatRetainedState(wrappedValue: false, "marker-expansion:\(stateID)")
    }

    private var title: String { activity?.summary ?? kind?.title ?? "" }
    private var accessibilityTitle: String { activity == nil ? title : "Talaria. \(title)" }
    private var hasDetails: Bool { !(content ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var reviewID: String? { activity?.target?.kind == "decision_review" && openReview != nil ? activity?.target?.id : nil }

    var body: some View {
        if let delivery {
            deliveryNotice(delivery)
        } else if case .contentRefused(let notice) = kind {
            refusedAsk(notice: notice)
        } else if kind == .failedTurn {
            failedTurnNotice
        } else if case .scheduledTask = kind {
            scheduledTaskNotice
        } else {
            disclosure
        }
    }

    /// TAL-2058: an ask the safety filter refused, greyed under the server's notice; nothing to open and no actions.
    private func refusedAsk(notice: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if !notice.isEmpty {
                noticeLine(notice)
            }
            Text(verbatim: content ?? "")
                .font(AppFont.body())
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, 24)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// TAL-1003: a webhook or cron delivery the Agent mirrored into a messaging chat, titled by its source with the
    /// delivered text beneath as Markdown, or the server's excerpt of a long one until Show more; no message actions.
    private func deliveryNotice(_ delivery: MessageDelivery) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            noticeLine(delivery.kind == .webhook
                ? String(localized: "Webhook “\(delivery.name)” delivered")
                : String(localized: "Scheduled job “\(delivery.name)” delivered"))
            noticeBody(delivery.body) { text in
                MarkdownRenderer(content: text)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var scheduledTaskNotice: some View {
        VStack(alignment: .leading, spacing: 6) {
            noticeLine(title)
            noticeBody(content ?? "") { text in
                Text(verbatim: text)
                    .font(AppFont.body())
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let copyText, !copyText.isEmpty {
                ChatCopyButton(copyText, label: String(localized: "Copy scheduled task"))
                    .font(AppFont.footnote())
                    .foregroundStyle(.secondary)
                    .buttonStyle(.borderless)
                    .padding(.leading, 10)
                    .padding(.vertical, -10)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func noticeBody<Content: View>(_ fullText: String, @ViewBuilder render: (String) -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            render(isExpanded ? fullText : excerpt ?? fullText)
            if excerpt != nil {
                ChatBodyCollapseToggle(isExpanded: $isExpanded)
            }
        }
        .padding(.leading, 24)
    }

    /// TAL-984: the server's failed-turn notice, one quiet line in its place; nothing to open and no actions.
    private var failedTurnNotice: some View {
        noticeLine(hasDetails ? content ?? "" : title).frame(maxWidth: .infinity, alignment: .leading)
    }

    /// A static line with the kind's glyph and quiet text: nothing to open.
    private func noticeLine(_ text: String) -> some View {
        TranscriptDisclosureRow(
            isExpanded: .constant(false), isInteractive: false, showsChevron: false,
            accessibilityLabel: text, identifier: "transcript-marker"
        ) {
            Image(systemName: iconName).resizable().scaledToFit()
                .foregroundStyle(.secondary).frame(width: 16, height: 16)
            Text(verbatim: text).font(AppFont.callout()).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var disclosure: some View {
        let body = (content ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        VStack(alignment: .leading, spacing: isExpanded ? 6 : 0) {
            TranscriptDisclosureRow(
                isExpanded: $isExpanded, isInteractive: hasDetails || reviewID != nil, showsChevron: hasDetails,
                accessibilityLabel: accessibilityTitle, hintsExpansion: !body.isEmpty,
                identifier: activity == nil ? "transcript-marker" : "transcript-activity",
                tap: reviewID.map { id in { openReview?(id) } }
            ) {
                if activity != nil {
                    SandalMark(height: 16, color: .secondary)
                } else {
                    Image(systemName: iconName).resizable().scaledToFit()
                        .foregroundStyle(.secondary).frame(width: 16, height: 16)
                }
                Text(verbatim: title).font(AppFont.callout())
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                    .truncationMode(.tail)
                    .foregroundStyle(activity == nil ? Color.primary : Color.secondary)
            }
            PendingSteerButtonsView(messageID: messageID)

            if isExpanded && !body.isEmpty {
                Text(verbatim: body)
                    .font(AppFont.caption())
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, 24)
                    .transition(ChatMotion.disclosureTransition(reduceMotion: reduceMotion))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contextMenu { PendingSteerButtonsView(messageID: messageID, inMenu: true) }
    }

    private var iconName: String {
        switch delivery?.kind {
        case .webhook: return "bolt.horizontal.circle"
        case .cron: return "calendar.badge.clock"
        case nil: break
        }
        switch kind {
        case .contextCompaction:
            return "arrow.down.right.and.arrow.up.left"
        case .preservedTaskList:
            return "checklist"
        case .contentRefused:
            return "xmark.shield"
        case .failedTurn:
            return "exclamationmark.triangle"
        case .scheduledTask:
            return "calendar.badge.clock"
        case nil:
            return "info.circle"
        }
    }
}

/// The transcript's flat disclosure line (TAL-1962): `label` leads, a turning chevron trails, and the whole row is one
/// plain button at least 44pt tall. Markers, branded activity and background results share it, so their chrome,
/// motion and VoiceOver hint stay one. `tap` replaces the toggle (a decision review opens instead); a row with nothing
/// to open is one static element with the same layout. Every transcript disclosure is one, so each reports its toggle
/// through `chatDisclosureToggled` and the reader's row stays put (TAL-2955).
struct TranscriptDisclosureRow<Label: View, Trailing: View>: View {
    @Binding var isExpanded: Bool
    var isInteractive = true
    var showsChevron = true
    let accessibilityLabel: String
    var hintsExpansion = true
    /// Replaces the expansion hint, as for a row whose tap shows its details beside the chat.
    var hint: String?
    let identifier: String
    var tap: (() -> Void)?
    @ViewBuilder let label: Label
    /// Status ahead of the chevron, such as a running call's time so far.
    @ViewBuilder let trailing: Trailing

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.chatDisclosureToggled) private var chatDisclosureToggled

    var body: some View {
        if isInteractive {
            Button {
                if let tap { tap(); return }
                chatDisclosureToggled()
                withAnimation(ChatMotion.disclosure(reduceMotion: reduceMotion)) { isExpanded.toggle() }
            } label: { row }
            .buttonStyle(.plain)
            .accessibilityLabel(accessibilityLabel)
            .accessibilityHint(hint ?? (!hintsExpansion ? "" : isExpanded ? String(localized: "Double tap to collapse details.") : String(localized: "Double tap to expand details.")))
            .accessibilityIdentifier(identifier)
        } else {
            row.accessibilityElement(children: .ignore).accessibilityLabel(accessibilityLabel)
        }
    }

    private var row: some View {
        HStack(spacing: 8) {
            label
            Spacer(minLength: 4)
            trailing
            if showsChevron {
                Image(systemName: "chevron.right").font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary).rotationEffect(.degrees(isExpanded ? 90 : 0))
            }
        }
        .frame(minHeight: 44).contentShape(Rectangle())
    }
}

extension TranscriptDisclosureRow where Trailing == EmptyView {
    init(isExpanded: Binding<Bool>, isInteractive: Bool = true, showsChevron: Bool = true, accessibilityLabel: String,
         hintsExpansion: Bool = true, identifier: String, tap: (() -> Void)? = nil, @ViewBuilder label: () -> Label) {
        self.init(isExpanded: isExpanded, isInteractive: isInteractive, showsChevron: showsChevron,
                  accessibilityLabel: accessibilityLabel, hintsExpansion: hintsExpansion, identifier: identifier, tap: tap,
                  label: label, trailing: { EmptyView() })
    }
}

/// An automatic background wakeup (TAL-460): one quiet line per finished item, never the user's bubble. The Agent's
/// reply follows as an ordinary message; tapping the lines shows the full notification.
struct BackgroundUpdateLinesView: View {
    let update: BackgroundUpdate
    let message: ChatMessage

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ChatRetainedState("background-expansion") private var isExpanded = false
    @ChatRetainedState("background-body") private var showsFullBody = false

    init(update: BackgroundUpdate, message: ChatMessage) {
        self.update = update
        self.message = message
        _isExpanded = ChatRetainedState(wrappedValue: false, "background:\(message.id):expanded")
        _showsFullBody = ChatRetainedState(wrappedValue: false, "background:\(message.id):body")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            TranscriptDisclosureRow(isExpanded: $isExpanded, accessibilityLabel: summaryAccessibilityLabel, identifier: "background-update-lines") {
                summary
            }
            if isExpanded {
                detail.padding(.leading, 24).transition(ChatMotion.disclosureTransition(reduceMotion: reduceMotion))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // The label and its spoken text are properties: inside the button's chain the type checker re-checked them
    // hundreds of times (TAL-2470).
    private var summary: some View {
        HStack(alignment: .top, spacing: 8) {
            if message.talariaActivity != nil { SandalMark(height: 16, color: .secondary) }
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(update.lines.enumerated()), id: \.offset) { _, line in
                    BackgroundLineRow(line: line, parentReview: update.reviewState)
                }
            }
        }
    }

    private var summaryAccessibilityLabel: String {
        let lines = update.lines.map { BackgroundLineRow.accessibilityText(for: $0, parentReview: update.reviewState) }
        return (message.talariaActivity == nil ? "" : "Talaria. ") + lines.joined(separator: ", ")
    }

    private var detail: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(verbatim: bodyText)
                .font(AppFont.caption())
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            if message.displayExcerpt != nil {
                Button(showsFullBody ? String(localized: "Show less") : String(localized: "Show more")) {
                    showsFullBody.toggle()
                }
                .font(AppFont.caption())
                .foregroundStyle(.secondary)
                .buttonStyle(.plain)
            }
        }
    }

    private var bodyText: String {
        if !showsFullBody, let excerpt = message.displayExcerpt { return excerpt }
        return message.content ?? ""
    }
}

private struct BackgroundLineRow: View {
    let line: BackgroundLine
    let parentReview: BackgroundReviewState?

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            Group {
                if line.reviewStateForDisplay == .reviewing {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: BackgroundWorkSheet.icon(line.reviewStateForDisplay))
                        .font(.system(size: 14))
                        .foregroundStyle(line.reviewStateForDisplay == .failed ? Color.orange : Color.secondary)
                }
            }
            .frame(width: 16, height: 16)
            .accessibilityHidden(true)
            Text(verbatim: line.label)
                .font(line.kind == .command ? AppFont.mono(style: .callout) : AppFont.callout())
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .help(Self.accessibilityText(for: line, parentReview: parentReview))
    }

    static func reviewLabel(_ state: BackgroundReviewState?) -> String {
        switch state {
        case .waiting: String(localized: "Waiting for the parent to review this result.")
        case .reviewing: String(localized: "The parent is reviewing this result.")
        case .reviewed: String(localized: "The parent reviewed this result.")
        case .failed: String(localized: "The worker or parent review failed.")
        case .unknown, nil: String(localized: "The worker or parent review outcome is unknown.")
        }
    }

    static func accessibilityText(for line: BackgroundLine, parentReview: BackgroundReviewState?) -> String {
        var text = "\(line.label). \(reviewLabel(line.reviewStateForDisplay))"
        if let parentReview, parentReview != line.reviewStateForDisplay {
            let state = reviewLabel(parentReview)
            text += " " + String(localized: "Parent review: \(state)")
        }
        return text
    }
}
