import SwiftUI
import TalariaKit

/// Newest-first paged run list under the task's recent output.
struct TaskRunHistorySection: View {
    static let anchor = "task-run-history"

    let viewModel: TaskDetailViewModel
    let onSelect: (CronRunSummary) -> Void
    let onLoadMore: () -> Void
    let onRetry: () -> Void
    var highlightedExecutionID: String?
    var notifications: UpdateNotificationCenterViewModel?
    let onMarkRead: @MainActor (CronCompletionNotice) async throws -> Void
    @State private var readError: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline) {
                Text("Run History")
                    .font(.headline)
                if let total = viewModel.runsTotal, viewModel.job.completionNotifications?.isEmpty != false {
                    Text("\(total) runs")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .id(Self.anchor)

            if let notices = viewModel.job.completionNotifications, !notices.isEmpty {
                ForEach(notices) { notice in
                    executionRow(notice)
                        .id(notice.executionId)
                }
                if let readError {
                    Text(readError)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
                if !viewModel.runs.isEmpty {
                    Text("Saved Output")
                        .font(.subheadline.weight(.semibold))
                }
            }

            if viewModel.isLoadingRuns && viewModel.runs.isEmpty {
                ProgressView("Loading history...")
                    .frame(maxWidth: .infinity, alignment: .center)
            } else if viewModel.runs.isEmpty, viewModel.runsErrorMessage == nil, viewModel.isHistorySupported {
                Text(viewModel.job.completionNotifications?.isEmpty == false ? "No saved output." : "No runs recorded yet.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }

            ForEach(viewModel.runs) { run in
                Button {
                    onSelect(run)
                } label: {
                    HStack(alignment: .firstTextBaseline) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(run.displayTitle)
                                .font(.subheadline.weight(.semibold))
                            if let subtitle = run.displaySubtitle {
                                Text(subtitle)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.vertical, 6)
                .accessibilityIdentifier("task-run-\(run.filename ?? "")")
            }

            if let errorMessage = viewModel.runsErrorMessage {
                Text(errorMessage)
                    .font(.footnote)
                    .foregroundStyle(.red)
                Button("Retry History", action: onRetry)
                    .font(.footnote)
            } else if viewModel.hasMoreRuns {
                Button(action: onLoadMore) {
                    if viewModel.isLoadingRuns {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                    } else {
                        Text("Load More Runs")
                            .frame(maxWidth: .infinity)
                    }
                }
                .buttonStyle(.bordered)
                .disabled(viewModel.isLoadingRuns)
            }
        }
    }

    private func executionRow(_ notice: CronCompletionNotice) -> some View {
        let selected = notice.executionId == highlightedExecutionID
        let unread = notifications?.showsUnread(id: notice.notificationId, unread: notice.unread) ?? notice.unread
        return HStack(spacing: 8) {
            CronCompletionStatus(outcome: notice.outcome)
            Text(Date(timeIntervalSince1970: notice.completedAt), format: .dateTime.month(.abbreviated).day().hour().minute())
                .font(.footnote)
                .foregroundStyle(.secondary)
            if unread { UnreadIndicator(label: "Unread completion") }
            Spacer(minLength: 4)
            if unread, notifications != nil {
                Button {
                    readError = nil
                    Task {
                        do {
                            try await onMarkRead(notice)
                        } catch where !APIError.isCancellation(error) {
                            readError = error.localizedDescription
                        } catch {}
                    }
                } label: {
                    Image(systemName: "checkmark")
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Mark run read")
                .help("Mark run read")
                .accessibilityIdentifier("task-execution-read-\(notice.executionId)")
            }
        }
        .frame(minHeight: 44)
        .padding(.horizontal, 8)
        .background(selected ? Color.accentColor.opacity(0.12) : .clear, in: .rect(cornerRadius: 8))
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("task-execution-\(notice.executionId)")
    }
}

/// One run's full output with copy and retry.
struct TaskRunOutputSheet: View {
    let viewModel: TaskDetailViewModel
    let run: CronRunSummary
    let onRetry: () -> Void
    let onDismiss: () -> Void

    @State private var didCopy = false

    var body: some View {
        NavigationStack {
            Group {
                if viewModel.isLoadingRunDetail {
                    ProgressView("Loading output...")
                } else if let errorMessage = viewModel.runDetailErrorMessage {
                    ContentUnavailableView {
                        Label("Could Not Load Run", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text(errorMessage)
                    } actions: {
                        Button("Try Again", action: onRetry)
                    }
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            if let subtitle = run.displaySubtitle {
                                Text(subtitle)
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                            if let content, !content.isEmpty {
                                Text(content)
                                    .font(.system(.body, design: .monospaced))
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(12)
                                    .background(Color(.secondarySystemBackground))
                                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            } else {
                                Text("Empty output")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding()
                    }
                }
            }
            .navigationTitle(run.displayTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Done", action: onDismiss)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        if let content { PlatformHooks.copyText(content) }
                        didCopy = true
                    } label: {
                        Label(didCopy ? "Copied" : "Copy Output", systemImage: didCopy ? "checkmark" : "doc.on.doc")
                    }
                    .disabled(content?.isEmpty != false)
                }
            }
        }
    }

    private var content: String? {
        viewModel.selectedRunDetail?.content ?? viewModel.selectedRunDetail?.snippet
    }
}

extension CronRunSummary {
    /// Output files are named by run time; prefer the server's mtime when present.
    var displayTitle: String {
        if let modified {
            return modified.formatted
        }
        let stem = (filename ?? "").replacingOccurrences(of: ".md", with: "")
        return stem.isEmpty ? String(localized: "Untitled run") : stem.replacingOccurrences(of: "_", with: " ")
    }

    var displaySubtitle: String? {
        var parts: [String] = []
        if let size {
            parts.append(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))
        }
        if let usage, let usageText = usage.summaryText {
            parts.append(usageText)
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

extension CronRunUsage {
    var summaryText: String? {
        var parts: [String] = []
        if let totalTokens {
            parts.append(String(localized: "\(totalTokens.formatted()) tokens"))
        }
        if let estimatedCostUsd {
            parts.append(estimatedCostUsd.formatted(.currency(code: "USD").precision(.fractionLength(2...4))))
        }
        if let durationSeconds {
            parts.append(Duration.seconds(durationSeconds).formatted(.units(allowed: [.minutes, .seconds], width: .narrow)))
        }
        if let model, !model.isEmpty {
            parts.append(model)
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}
