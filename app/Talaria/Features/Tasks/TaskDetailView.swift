import SwiftUI
import TalariaKit

struct TaskDetailView: View {
    let server: URL
    let onAPIError: (Error) -> Void
    let onMutation: (CronJobListMutation) -> Void
    let historyExecutionID: String?
    let notifications: UpdateNotificationCenterViewModel?
    let refreshTaskList: @MainActor () async -> Void

    @State private var viewModel: TaskDetailViewModel
    @State private var isPresentingEditTask = false
    @State private var editDraft: CronJobEditorDraft?
    @State private var isConfirmingDelete = false
    @State private var reads = ScreenReads()
    @Environment(\.dismiss) private var dismiss

    /// Run history and a run's detail load beside the output; each supersedes only its own earlier read.
    private enum ReadKey { case history, run }

    init(
        job: CronJob,
        runningElapsed: Double?,
        isRunning: Bool,
        server: URL,
        historyExecutionID: String? = nil,
        notifications: UpdateNotificationCenterViewModel? = nil,
        refreshTaskList: @escaping @MainActor () async -> Void = {},
        onAPIError: @escaping (Error) -> Void,
        onMutation: @escaping (CronJobListMutation) -> Void = { _ in }
    ) {
        self.server = server
        self.onAPIError = onAPIError
        self.onMutation = onMutation
        self.historyExecutionID = historyExecutionID
        self.notifications = notifications
        self.refreshTaskList = refreshTaskList
        _viewModel = State(initialValue: TaskDetailViewModel(job: job, runningElapsed: runningElapsed, isRunning: isRunning, server: server))
    }

    var body: some View {
        ScrollViewReader { scroll in
            detailContent
                .task(id: executionAnchor) {
                    if let executionAnchor { scroll.scrollTo(executionAnchor, anchor: .top) }
                }
        }
    }

    private var executionAnchor: String? {
        guard let historyExecutionID else { return nil }
        return viewModel.job.completionNotifications?.contains { $0.executionId == historyExecutionID } == true
            ? historyExecutionID : TaskRunHistorySection.anchor
    }

    private var detailContent: some View {
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 16) {
                // An inbox destination names a store. Its history requests can use that
                // identity, whereas the older recent-output and task actions cannot.
                if historyExecutionID == nil {
                    headerSection
                    actionStatusSection
                    metadataSection
                    recentOutput
                }
                historySection.padding(.top, 8)
            }
            .padding()
        }
        .sheet(item: selectedRunBinding) { run in
            TaskRunOutputSheet(
                viewModel: viewModel,
                run: run,
                onRetry: { reads.start(ReadKey.run) { await viewModel.loadRunDetail(run) } },
                onDismiss: { viewModel.dismissRun() }
            )
        }
        .navigationTitle(viewModel.job.displayName)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                RefreshToolbarButton(isLoading: historyExecutionID == nil ? viewModel.isLoading : viewModel.isLoadingRuns) {
                    reads.start {
                        if historyExecutionID == nil { await loadOutput() }
                        else { await refreshDetail() }
                    }
                }
            }
            if historyExecutionID == nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button {
                            Task { await runNow() }
                        } label: {
                            Label("Run Now", systemImage: "play.fill")
                        }
                        .disabled(isActionDisabled)

                        if viewModel.job.resumable != nil {
                            Button {
                                Task { await togglePauseResume() }
                            } label: {
                                Label(pauseResumeTitle, systemImage: pauseResumeSystemImage)
                            }
                            .disabled(isActionDisabled)
                        }

                        Button {
                            editDraft = viewModel.takeEditorDraft()
                            viewModel.clearActionError()
                            isPresentingEditTask = true
                        } label: {
                            Label("Edit", systemImage: "pencil")
                        }
                        .disabled(isActionDisabled)

                        Divider()

                        Button(role: .destructive) {
                            isConfirmingDelete = true
                        } label: {
                            Label("Delete", systemImage: "trash")
                        }
                        .disabled(isActionDisabled)
                    } label: {
                        Label("Task Actions", systemImage: "ellipsis.circle")
                    }
                    .disabled(viewModel.isMutating)
                }
            }
        }
        .sheet(isPresented: $isPresentingEditTask) {
            CronJobEditorSheet(
                title: String(localized: "Edit Task"),
                client: viewModel.client,
                draft: editDraft ?? viewModel.editorDraft,
                baselineDraft: CronJobEditorDraft(job: viewModel.job),
                saveTitle: String(localized: "Save"),
                isSaving: viewModel.isMutating,
                errorMessage: viewModel.actionErrorMessage,
                deliveryOptions: viewModel.deliveryOptions,
                onSaveResponseWrapping: { wrapping in
                    _ = await viewModel.updateResponseWrapping(wrapping)
                    handleActionResult()
                }
            ) { draft in
                let didUpdate = await viewModel.update(from: draft)
                handleActionResult()
                return didUpdate
            }
        }
        .alert("Delete Task?", isPresented: $isConfirmingDelete) {
            Button("Delete", role: .destructive) {
                Task { await deleteTask() }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This removes the scheduled task from the Hermes server.")
        }
        .task {
            if historyExecutionID == nil { await loadOutput() }
            else { await refreshDetail() }
        }
        .refreshable {
            await refreshDetail()
        }
        .refreshesLive(
            on: .cronRun,
            every: viewModel.isRunning ? .seconds(5) : .seconds(30),
            showsStatus: true
        ) {
            await refreshDetail()
        }
        .ownsReads(reads)
    }

    private var historySection: some View {
        TaskRunHistorySection(
            viewModel: viewModel,
            onSelect: { run in reads.start(ReadKey.run) { await viewModel.loadRunDetail(run) } },
            onLoadMore: { reads.start(ReadKey.history) { await viewModel.loadRunHistory() } },
            onRetry: { reads.start(ReadKey.history) { await viewModel.retryRunHistory() } },
            highlightedExecutionID: historyExecutionID,
            notifications: notifications,
            onMarkRead: markRunRead
        )
    }

    @ViewBuilder
    private var recentOutput: some View {
        if viewModel.isLoading && viewModel.outputs.isEmpty {
            ProgressView("Loading output...")
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.top, 24)
        } else if let errorMessage = viewModel.errorMessage, viewModel.outputs.isEmpty {
            ContentUnavailableView {
                Label("Could Not Load Output", systemImage: "exclamationmark.triangle")
            } description: {
                Text(errorMessage)
            } actions: {
                Button("Try Again") { reads.start { await loadOutput() } }
            }
            .padding(.top, 24)
        } else if viewModel.outputs.isEmpty {
            ContentUnavailableView {
                Label("No Recent Output", systemImage: "doc.text")
            } description: {
                Text("This task has not produced any output yet.")
            }
            .padding(.top, 24)
        } else {
            outputsSection
        }
    }

    private func refreshDetail() async {
        if historyExecutionID == nil {
            await viewModel.refresh()
        } else {
            async let job: Void = viewModel.refreshJob()
            await viewModel.loadRunHistory(reset: true)
            await job
        }
    }

    @ViewBuilder
    private var headerSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(viewModel.job.displayName)
                    .font(.title2.bold())
                    .lineLimit(2)

                Spacer(minLength: 8)

                StatusBadge(
                    text: viewModel.isRunning ? String(localized: "Running") : viewModel.job.status.label,
                    color: statusColor
                )
            }

            if let prompt = viewModel.job.prompt, !prompt.isEmpty {
                Text(prompt)
                    .font(.body)
                    .foregroundStyle(.secondary)
                    .lineLimit(5)
            }
        }
    }

    @ViewBuilder
    private var actionStatusSection: some View {
        if viewModel.showsMutationProgress {
            HStack(spacing: 8) {
                ProgressView()
                Text("Updating task...")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        } else if let actionErrorMessage = viewModel.actionErrorMessage {
            Text(actionErrorMessage)
                .font(.footnote)
                .foregroundStyle(.red)
        }
    }

    @ViewBuilder
    private var metadataSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            CronJobMetadataRow(
                title: String(localized: "Schedule"),
                value: viewModel.job.scheduleText ?? String(localized: "Not available")
            )

            CronJobMetadataRow(
                title: String(localized: "Next"),
                value: viewModel.job.nextRunAt?.formatted ?? String(localized: "Not available")
            )

            CronJobMetadataRow(
                title: String(localized: "Last"),
                value: viewModel.job.lastRunAt?.formatted ?? String(localized: "Never")
            )

            if let runningElapsed = viewModel.runningElapsed {
                CronJobMetadataRow(
                    title: String(localized: "Elapsed"),
                    value: elapsedText(runningElapsed)
                )
            }

            CronJobMetadataRow(
                title: String(localized: "Deliver"),
                value: viewModel.job.deliver ?? "local"
            )

            if let wrapping = viewModel.responseWrapping {
                CronJobMetadataRow(title: String(localized: "Wrap Output"), value: wrapping.title)
            }

            if let model = viewModel.job.model, !model.isEmpty {
                CronJobMetadataRow(title: String(localized: "Model"), value: model)
            }

            if let provider = viewModel.job.provider, !provider.isEmpty {
                CronJobMetadataRow(title: String(localized: "Provider"), value: provider)
            }

            if let profile = viewModel.job.profile, !profile.isEmpty {
                CronJobMetadataRow(title: String(localized: "Profile"), value: profile)
            }

            if let notifyOnSuccess = viewModel.job.notifyOnSuccess {
                CronJobMetadataRow(title: String(localized: "Notify on Success"), value: notifyOnSuccess ? String(localized: "On") : String(localized: "Off"))
            }

            if let notifyOnFailure = viewModel.job.notifyOnFailure {
                CronJobMetadataRow(title: String(localized: "Notify on Failure"), value: notifyOnFailure ? String(localized: "On") : String(localized: "Off"))
            }

            if let toastNotifications = viewModel.job.toastNotifications {
                CronJobMetadataRow(title: String(localized: "Toasts"), value: toastNotifications ? String(localized: "On") : String(localized: "Off"))
            }

            if let skills = viewModel.job.skills, !skills.isEmpty {
                CronJobMetadataRow(title: String(localized: "Skills"), value: skills.joined(separator: ", "))
            }

            if let error = viewModel.job.lastError ?? viewModel.job.lastDeliveryError, !error.isEmpty {
                CronJobMetadataRow(title: String(localized: "Error"), value: error)
                    .foregroundStyle(.red)
            }

            if let failure = viewModel.job.lastFailure {
                CronJobMetadataRow(title: String(localized: "Failed"), value: failure.displayText)
            }
        }
        .font(.footnote)
    }

    @ViewBuilder
    private var outputsSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Recent Output")
                .font(.headline)

            ForEach(viewModel.outputs) { output in
                VStack(alignment: .leading, spacing: 8) {
                    Text(output.filename ?? String(localized: "Untitled"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.secondary)

                    if let content = output.content, !content.isEmpty {
                        Text(content)
                            .font(.system(.body, design: .monospaced))
                            .textSelection(.enabled)
                            .padding(12)
                            .background(Color(.secondarySystemBackground))
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    } else {
                        Text("Empty output")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.vertical, 8)
            }
        }
    }

    /// Dismissing the sheet clears the selection so a late response is dropped.
    private var selectedRunBinding: Binding<CronRunSummary?> {
        Binding(
            get: { viewModel.selectedRun },
            set: { if $0 == nil { viewModel.dismissRun() } }
        )
    }

    private var statusColor: Color {
        if viewModel.isRunning {
            return .blue
        }

        switch viewModel.job.status {
        case .active:
            return .green
        case .paused, .off:
            return .orange
        case .error:
            return .red
        case .needsAttention, .scheduleError:
            return .yellow
        case .unknown:
            return .gray
        }
    }

    private var isActionDisabled: Bool {
        viewModel.isMutating || viewModel.job.jobId == nil
    }

    private var pauseResumeTitle: String {
        shouldResume ? String(localized: "Resume") : String(localized: "Pause")
    }

    private var pauseResumeSystemImage: String {
        shouldResume ? "play.circle" : "pause.circle"
    }

    private var shouldResume: Bool {
        viewModel.job.resumable == true
    }

    private func elapsedText(_ elapsed: Double) -> String {
        if elapsed < 60 {
            return "\(Int(elapsed.rounded()))s"
        }

        let minutes = Int(elapsed / 60)
        let seconds = Int(elapsed.truncatingRemainder(dividingBy: 60))
        return "\(minutes)m \(seconds)s"
    }

    private func loadOutput() async {
        await viewModel.load()

        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }
    }

    private func markRunRead(_ notice: CronCompletionNotice) async throws {
        guard let notifications else { return }
        do {
            try await notifications.markCronCompletionRead(notice) {
                async let detail: Void = viewModel.refreshJob()
                await refreshTaskList()
                await detail
            }
        } catch {
            onAPIError(error)
            throw error
        }
    }

    private func runNow() async {
        _ = await viewModel.runNow()
        handleActionResult()
    }

    private func togglePauseResume() async {
        if shouldResume {
            _ = await viewModel.resume()
        } else {
            _ = await viewModel.pause()
        }
        handleActionResult()
    }

    private func deleteTask() async {
        let didDelete = await viewModel.delete()
        handleActionResult()

        if didDelete {
            dismiss()
        }
    }

    private func handleActionResult() {
        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }

        // An already-running refusal fails yet still tells the list the job runs (TAL-835).
        guard let mutation = viewModel.lastMutation else {
            return
        }

        onMutation(mutation)
    }
}
