import Foundation
import Observation
import SwiftUI
import TalariaKit

extension View {
    /// Attach to the current modal host so an update can open over Settings without dismissing it.
    func updatingPresentation(
        _ updates: UpdateNotificationCenterViewModel, isEnabled: Bool = true, onAPIError: @escaping (Error) -> Void
    ) -> some View {
        modifier(UpdatingPresentation(updates: updates, isEnabled: isEnabled, onAPIError: onAPIError))
    }
}

private struct UpdatingPresentation: ViewModifier {
    let updates: UpdateNotificationCenterViewModel
    let isEnabled: Bool
    let onAPIError: (Error) -> Void

    func body(content: Content) -> some View {
        let showsUpdate = updates.updating != nil || updates.updateTimedOut || updates.isStartingUpdate
        return content.sheet(isPresented: Binding {
            isEnabled && showsUpdate
        } set: { presented in
            if !presented, isEnabled { updates.closeUpdating() }
        }) {
            UpdatingSheet(updates: updates, onAPIError: onAPIError)
        }
    }
}

/// The Updating sheet (TAL-2842): the server's record for one update as a timeline, from the tap that started it.
struct UpdatingSheet: View {
    let updates: UpdateNotificationCenterViewModel
    let onAPIError: (Error) -> Void
    @State private var retainedContent: SheetContent?

    private enum SheetContent: Equatable {
        case starting
        case record(UpdateNotificationRecord)
        case unverified
    }

    private var currentContent: SheetContent? {
        if let record = updates.updating { return .record(record) }
        if updates.updateTimedOut { return .unverified }
        return updates.isStartingUpdate ? .starting : nil
    }

    var body: some View {
        let content = currentContent ?? retainedContent
        let record: UpdateNotificationRecord? = if case let .record(value) = content { value } else { nil }
        let close: (label: LocalizedStringKey, shown: Bool) = record?.closeBehavior == .restartLater
            ? ("Restart later", true) : ("Close", record?.closeBehavior == .close || content == .unverified)
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(record?.title ?? String(localized: "Updating"))
                        .font(.title3.bold())
                        .accessibilityAddTraits(.isHeader)
                    if let record { UpdatingSummaryLine(record: record) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if close.shown {
                    Button { updates.closeUpdating() } label: {
                        RoundIconGlyph(systemImage: "xmark", fill: Color(.tertiarySystemFill), glyph: .primary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(close.label))
                    .help(Text(close.label))
                }
            }
            .padding(.top, 12)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    switch content {
                    case let .record(record): UpdatingRecordContent(record: record, reconnectAttempts: updates.reconnectAttempts)
                    case .starting:
                        UpdatingStepRow(id: "starting", label: String(localized: "Starting"), node: .active, isLast: true) {
                            UpdatingReconnectLine(attempts: updates.reconnectAttempts)
                        }
                    case .unverified:
                        Text("Couldn't verify that the update finished. Check the server and its update notifications.")
                    case nil: EmptyView()
                    }
                    if let error = updates.updateActionError {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .font(.footnote)
                            .foregroundStyle(.red)
                            .padding(.top, 12)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 16)
            }
            if let record, !record.actions.isEmpty {
                HStack(spacing: 12) {
                    Spacer()
                    ForEach(record.actions) { action in
                        UpdateNotificationActionButton(action: action, isPerforming: updates.isPerforming(action, for: record), iconOnly: true) {
                            Task {
                                await updates.perform(action, for: record)
                                if let error = updates.lastError { onAPIError(error) }
                            }
                        }
                    }
                }
                .padding(.bottom, 12)
            }
        }
        .padding(.horizontal, 20)
        .presentationDetents([.large])
        .adaptiveFormPresentation()
        .interactiveDismissDisabled(content == .starting || record?.presentsDialog == true || (record != nil && record?.closeBehavior != .close))
        .onChange(of: currentContent, initial: true) { _, content in
            // SwiftUI draws the sheet while it dismisses, after the center has cleared the record.
            if let content { retainedContent = content }
        }
        .task(id: record?.closeBehavior == .auto ? record?.id : nil) {
            guard record?.closeBehavior == .auto else { return }
            do { try await Task.sleep(for: .milliseconds(2_500)) } catch { return }
            updates.closeUpdating()
        }
    }
}

/// "1.25.2 → 1.25.3 · 1m 5s": the versions and the time since the update started, ticking while it runs.
private struct UpdatingSummaryLine: View {
    let record: UpdateNotificationRecord

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let parts = [versionRange(record.fromVersion, record.toVersion), updatingClock(record, now: context.date)].compactMap { $0 }
            if !parts.isEmpty {
                Text(verbatim: parts.joined(separator: " · "))
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
    }
}

/// The record's steps, or the finished update, or the server's message when it lists no steps.
private struct UpdatingRecordContent: View {
    let record: UpdateNotificationRecord
    let reconnectAttempts: Int

    var body: some View {
        let steps = record.steps ?? []
        if record.phase == "succeeded" {
            VStack(spacing: 8) {
                UpdatingDoneMark()
                // Without `to_version`, the server's last step names the version it verified.
                Text(verbatim: record.toVersion.map { "\(UpdateTarget(rawValue: record.target ?? "")?.displayName ?? record.title) \($0)" }
                    ?? steps.last?.label ?? record.title)
                    .font(.title3.weight(.semibold))
                if let duration = updatingElapsed(record, now: .now) {
                    Text("Updated in \(duration)")
                        .foregroundStyle(.secondary)
                }
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 24)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("updating-done")
            if record.closeBehavior == .auto {
                Text("Closing…")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
            }
            // A success that needs attention, such as an Agent update that kept local edits in the stash.
            if let detail = record.detail, !detail.isEmpty {
                Text(verbatim: detail)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
        } else if steps.isEmpty {
            Text(verbatim: record.detail ?? record.message)
        } else {
            ForEach(steps) { step in
                let node = UpdatingStepNode.Kind(state: step.state, waiting: record.phase == "waiting_for_idle"
                    || record.restartWaitingFor?.isEmpty == false)
                UpdatingStepRow(id: step.id, label: step.label, node: node, isLast: step.id == steps.last?.id,
                                duration: step.state == "done" ? updatingDuration(from: step.startedAt, to: step.finishedAt) : nil) {
                    if step.state == "active" { activeDetail(step) }
                    if step.state == "failed" { failure }
                    if step.state == "active" || step.state == "failed", let lines = record.outputTail, !lines.isEmpty {
                        UpdatingOutput(lines: lines)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func activeDetail(_ step: UpdateNotificationRecord.Step) -> some View {
        if reconnectAttempts > 0 {
            UpdatingReconnectLine(attempts: reconnectAttempts)
        } else if let detail = step.detail, !detail.isEmpty {
            Text(verbatim: detail)
                .font(.footnote)
                .lineLimit(2)
        }
        if let progress = step.progress, progress.total > 0 {
            let fraction = Double(progress.done) / Double(progress.total)
            VStack(alignment: .leading, spacing: 4) {
                ProgressRailView(percent: fraction * 100, height: 4)
                Text(verbatim: progress.unit == "bytes"
                     ? "\(Int64(progress.done).formatted(.byteCount(style: .file))) / \(Int64(progress.total).formatted(.byteCount(style: .file)))"
                     : fraction.formatted(.percent.precision(.fractionLength(0))))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("updating-progress")
        }
        if let waits = record.restartWaitingFor, !waits.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(waits.enumerated()), id: \.offset) { _, wait in
                    HStack(spacing: 6) {
                        StateDot(tint: .accentColor)
                        Text(verbatim: wait.label)
                    }
                    .kindChip(inHeader: true)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("updating-restart-wait")
                }
            }
        }
    }

    /// TAL-2840: one summary line and each stopped service once, in place of the raw detail.
    @ViewBuilder
    private var failure: some View {
        if let summary = record.failureSummary {
            Text(verbatim: summary)
                .font(.footnote)
                .foregroundStyle(.secondary)
            ForEach(Array((record.failureReasons ?? []).enumerated()), id: \.offset) { _, reason in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    StateDot(tint: .orange)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(verbatim: reason.subject).font(.footnote.weight(.medium))
                        Text(verbatim: reason.reason).font(.footnote).foregroundStyle(.secondary)
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("updating-failure-reason")
            }
        } else {
            Text(verbatim: record.detail ?? record.message)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
        }
    }
}

private struct UpdatingReconnectLine: View {
    let attempts: Int

    var body: some View {
        if attempts > 0 {
            Text("Server offline, reconnecting · try \(attempts)")
                .font(.footnote)
                .foregroundStyle(.orange)
        }
    }
}

/// The last lines of npm and Git output, collapsed until asked for.
private struct UpdatingOutput: View {
    let lines: [String]
    @State private var expanded = false

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            Text(verbatim: lines.joined(separator: "\n"))
                .font(.caption.monospaced())
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 4)
        } label: {
            Text("Output").font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
        }
        .tint(.secondary)
        .accessibilityIdentifier("updating-output")
    }
}

/// One step on the timeline's path, for every state: its node, label, trailing duration and what the state adds.
private struct UpdatingStepRow<Content: View>: View {
    let id: String
    let label: String
    let node: UpdatingStepNode.Kind
    let isLast: Bool
    var duration: String?
    @ViewBuilder let content: Content

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(spacing: 4) {
                UpdatingStepNode(kind: node).padding(.top, 2)
                if !isLast {
                    Rectangle()
                        .fill(node == .done ? Color.accentColor : Color.secondary.opacity(0.3))
                        .frame(width: 2)
                        .frame(maxHeight: .infinity)
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(verbatim: label)
                        .font(node.isCurrent ? .body.weight(.semibold) : .body)
                        .foregroundStyle(node.labelTone)
                        .accessibilityValue(Text(node.status))
                        .accessibilityIdentifier("updating-step-\(id)")
                    Spacer(minLength: 0)
                    if let duration {
                        Text(verbatim: duration)
                            .font(.footnote.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
                content
            }
            .padding(.bottom, isLast ? 0 : 16)
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .contain)
    }
}

/// The timeline's ring marks: filled with a check when done, a turning arc while active (orange while a restart
/// waits, still under Reduce Motion), hollow while pending, red when the step failed.
private struct UpdatingStepNode: View {
    enum Kind: Equatable {
        case done, active, waiting, pending, failed

        init(state: String, waiting: Bool) {
            self = switch state {
            case "done": .done
            case "active": waiting ? .waiting : .active
            case "failed": .failed
            default: .pending
            }
        }

        var isCurrent: Bool { self == .active || self == .waiting || self == .failed }

        var labelTone: Color {
            switch self {
            case .pending: .secondary
            case .failed: .red
            case .waiting: .orange
            case .done, .active: .primary
            }
        }

        var status: LocalizedStringKey {
            switch self {
            case .done: "Complete"
            case .active: "Running"
            case .waiting: "Waiting"
            case .failed: "Failed"
            case .pending: "Queued"
            }
        }
    }

    let kind: Kind
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 22
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            switch kind {
            case .done: mark("checkmark", Color.accentColor)
            case .failed: mark("exclamationmark", .red)
            case .pending: Circle().strokeBorder(Color.secondary.opacity(0.6), lineWidth: 2)
            case .active, .waiting:
                let tint: Color = kind == .waiting ? .orange : .accentColor
                TimelineView(.animation(paused: reduceMotion)) { context in
                    let turn = reduceMotion ? 0 : context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.2) / 1.2
                    ZStack {
                        Circle().stroke(tint.opacity(0.2), lineWidth: 2)
                        Circle().trim(from: 0, to: 0.3)
                            .stroke(tint, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                            .rotationEffect(.degrees(turn * 360))
                    }
                    .padding(1)
                }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private func mark(_ symbol: String, _ tint: Color) -> some View {
        Circle().fill(tint)
            .overlay(Image(systemName: symbol).font(.system(size: size * 0.5, weight: .bold)).foregroundStyle(.white))
    }
}

/// A step's or update's duration, such as "20s" or "1m 10s".
private func updatingDuration(from start: String?, to end: String?) -> String? {
    guard let start = start.flatMap(UpdateNotificationTimestamp.date(from:)),
          let end = end.flatMap(UpdateNotificationTimestamp.date(from:)) else { return nil }
    return updatingDuration(end.timeIntervalSince(start))
}

private func updatingDuration(_ seconds: TimeInterval) -> String {
    Duration.seconds(max(0, seconds.rounded())).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .narrow))
}

/// How long the update has run: until the server's `finished_at`, or until now while it can still move on.
private func updatingSeconds(_ record: UpdateNotificationRecord, now: Date) -> TimeInterval? {
    guard let start = record.startedAt.flatMap(UpdateNotificationTimestamp.date(from:)) else { return nil }
    let end = record.finishedAt.flatMap(UpdateNotificationTimestamp.date(from:)) ?? now
    return end.timeIntervalSince(start)
}

private func updatingElapsed(_ record: UpdateNotificationRecord, now: Date) -> String? {
    updatingSeconds(record, now: now).map(updatingDuration)
}

/// The header's running clock, "0:42" or "1:04:10".
private func updatingClock(_ record: UpdateNotificationRecord, now: Date) -> String? {
    updatingSeconds(record, now: now).map { seconds in
        let duration = Duration.seconds(max(0, seconds.rounded()))
        return duration.formatted(.time(pattern: seconds >= 3600 ? .hourMinuteSecond : .minuteSecond))
    }
}

/// The finished update's mark: a large green circle with a check.
private struct UpdatingDoneMark: View {
    @ScaledMetric(relativeTo: .largeTitle) private var size: CGFloat = 84

    var body: some View {
        Circle().fill(Color.green)
            .frame(width: size, height: size)
            .overlay(Image(systemName: "checkmark").font(.system(size: size * 0.5, weight: .bold)).foregroundStyle(.white))
            .padding(.bottom, 10)
            .accessibilityHidden(true)
    }
}

struct UpdateNotificationsSheet: View {
    @Bindable var viewModel: UpdateNotificationCenterViewModel
    let onAPIError: (Error) -> Void
    let openDestination: (UpdateNotificationDestination) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if viewModel.isLoading && viewModel.notifications.isEmpty {
                    ProgressView("Loading updates…")
                } else if let errorMessage = viewModel.errorMessage, viewModel.notifications.isEmpty {
                    ContentUnavailableView {
                        Label("Updates Unavailable", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text(errorMessage)
                    } actions: {
                        Button("Try Again") { Task { await viewModel.load(); handleError() } }
                    }
                } else if viewModel.notifications.isEmpty {
                    ContentUnavailableView(
                        "No Notifications Yet",
                        systemImage: "bell",
                        description: Text("Recent activity and alerts from this server will appear here.")
                    )
                } else {
                    List {
                        if let errorMessage = viewModel.errorMessage {
                            HStack(alignment: .top, spacing: 10) {
                                Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                                    .font(.footnote)
                                    .foregroundStyle(.red)
                                Spacer(minLength: 8)
                                Button("Try Again") {
                                    Task { await viewModel.refresh(); handleError() }
                                }
                                .font(.footnote.weight(.semibold))
                            }
                            .accessibilityElement(children: .contain)
                        }
                        ForEach(viewModel.notifications) { notification in
                            UpdateNotificationRow(
                                notification: notification,
                                showsUnread: viewModel.showsUnread(id: notification.id, unread: notification.unread),
                                isPerforming: { viewModel.isPerforming($0, for: notification) },
                                perform: { action in
                                    Task { await viewModel.perform(action, for: notification); handleError() }
                                },
                                openDestination: { destination in
                                    if notification.isCronCompletion {
                                        openDestination(destination)
                                    } else {
                                        Task {
                                            await viewModel.markRead(notification)
                                            handleError()
                                            openDestination(destination)
                                        }
                                    }
                                }
                            )
                                .swipeActions(edge: .trailing, allowsFullSwipe: notification.canDismiss) {
                                    if notification.canDismiss {
                                        Button(role: .destructive) {
                                            Task { await viewModel.dismiss(notification); handleError() }
                                        } label: {
                                            Label("Dismiss", systemImage: "trash")
                                        }
                                    }
                                }
                        }
                    }
                    .listStyle(.plain)
                    .refreshable { await viewModel.refresh(); handleError() }
                }
            }
            .navigationTitle("Notifications")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Clear All") {
                        Task { await viewModel.clearAll(); handleError() }
                    }
                    .disabled(!viewModel.canClear || viewModel.isClearing)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .task {
            await viewModel.load()
            handleError()
            guard viewModel.supportsNotifications else { dismiss(); return }
            await viewModel.markAllRead()
            handleError()
        }
    }

    private func handleError() {
        if let error = viewModel.lastError { onAPIError(error) }
    }
}

private struct UpdateNotificationRow: View {
    let notification: UpdateNotificationRecord
    let showsUnread: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let isPerforming: (UpdateNotificationAction) -> Bool
    let perform: (UpdateNotificationAction) -> Void
    let openDestination: (UpdateNotificationDestination) -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: symbol)
                .font(.title3)
                .foregroundStyle(tint)
                .symbolEffect(.pulse, options: .repeating, isActive: isActive)
                .frame(width: 28, height: 28)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(notification.title)
                        .font(.subheadline.weight(.semibold))
                    if showsUnread {
                        UnreadIndicator(label: "Unread")
                    }
                }
                Text(notification.message)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if let detail = notification.detail, !detail.isEmpty {
                    Text(verbatim: detail)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(nil)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                ForEach(notification.actions) { action in
                    UpdateNotificationActionButton(action: action, isPerforming: isPerforming(action)) { perform(action) }
                }
                if let destination = notification.destination, destination.key == "settings.system" {
                    Button(destination.label) { openDestination(destination) }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                } else if let destination = notification.destination, let history = destination.taskHistory {
                    Button { openDestination(destination) } label: {
                        Image(systemName: "clock.arrow.circlepath")
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(destination.label)
                    .help(destination.label)
                    .accessibilityIdentifier("task-history-\(history.executionID)")
                }
                if let date = Self.timestamp(from: notification.updatedAt) {
                    Text(date, format: .dateTime.month(.abbreviated).day().hour().minute())
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                }
            }
        }
        .padding(.vertical, 4)
        .listRowBackground(notification.requiresInteraction ? Color.red.opacity(0.08) : nil)
        .accessibilityElement(children: .contain)
    }

    private var isActive: Bool {
        notification.active && !reduceMotion
    }

    private var symbol: String {
        if notification.severity == "critical" { return "exclamationmark.triangle.fill" }
        return switch notification.phase {
        case "succeeded": "checkmark.circle.fill"
        case "blocked", "awaiting_confirmation": "clock.badge.exclamationmark"
        case "failed", "unknown": "exclamationmark.triangle.fill"
        default: "arrow.triangle.2.circlepath"
        }
    }

    private var tint: Color {
        if notification.severity == "critical" { return .red }
        return switch notification.phase {
        case "succeeded": .green
        case "blocked", "awaiting_confirmation": .orange
        case "failed", "unknown": .red
        default: .accentColor
        }
    }

    private static func timestamp(from value: String) -> Date? {
        UpdateNotificationTimestamp.date(from: value)
    }

}

private struct UpdateNotificationActionButton: View {
    let action: UpdateNotificationAction
    let isPerforming: Bool
    /// The Updating sheet's footer shows each action as its symbol, with the label as its name and tooltip.
    var iconOnly = false
    let perform: () -> Void

    var body: some View {
        Group {
            if iconOnly {
                Button(role: role, action: perform) {
                    switch action.style {
                    case "primary": RoundIconGlyph(systemImage: symbol, fill: .accentColor, glyph: .white)
                    case "destructive": RoundIconGlyph(systemImage: symbol, fill: .red, glyph: .white)
                    default: RoundIconGlyph(systemImage: symbol, fill: Color(.tertiarySystemFill), glyph: .primary)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(action.label)
                .help(action.label)
            } else if action.style == "primary" {
                Button(action.label, action: perform)
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
            } else {
                Button(action.label, role: role, action: perform)
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
        }
        .disabled(isPerforming)
    }

    private var role: ButtonRole? { action.style == "destructive" ? .destructive : nil }

    /// `docs/design-system.md` §12: restart, reload and retry share the refresh symbol.
    private var symbol: String {
        if ["restart", "reload", "retry", "refresh"].contains(where: action.id.hasPrefix) { return "arrow.clockwise" }
        if action.id.contains("log") { return "doc.text" }
        return "arrow.right.circle"
    }
}
