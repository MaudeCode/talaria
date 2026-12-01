import Foundation
import Observation

@MainActor
@Observable
public final class TaskDetailViewModel {
    public private(set) var job: CronJob
    public private(set) var runningElapsed: Double?
    /// The server's list says the job runs (TAL-835), possibly in another process the status poll cannot see.
    private var isListedRunning: Bool

    public private(set) var outputs: [CronOutputItem] = []
    /// Server-provided deliver targets; `nil` while unknown or when the
    /// endpoint is unavailable (the editor then falls back to free text).
    public private(set) var deliveryOptions: [CronDeliveryOption]?
    public private(set) var isLoading = false
    public private(set) var isMutating = false
    public private(set) var errorMessage: String?
    public private(set) var actionErrorMessage: String?
    public private(set) var lastError: Error?
    public private(set) var lastMutation: CronJobListMutation?
    private var optimisticResponseWrapping: CronResponseWrapping?
    private var isUpdatingResponseWrapping = false
    private var wrappingWriteGeneration = 0
    private var rejectedEditorDraft: CronJobEditorDraft?

    public var responseWrapping: CronResponseWrapping? {
        optimisticResponseWrapping ?? job.responseWrapping
    }

    public var showsMutationProgress: Bool {
        isMutating && !isUpdatingResponseWrapping
    }

    public var editorDraft: CronJobEditorDraft {
        var draft = rejectedEditorDraft ?? CronJobEditorDraft(job: job)
        draft.responseWrapping = responseWrapping
        return draft
    }

    /// Restore a rejected draft once. Canceling the reopened editor discards it.
    public func takeEditorDraft() -> CronJobEditorDraft {
        defer { rejectedEditorDraft = nil }
        return editorDraft
    }

    /// Newest-first run history, paged through `GET /api/crons/history`.
    public private(set) var runs: [CronRunSummary] = []
    public private(set) var runsTotal: Int?
    public private(set) var hasMoreRuns = false
    public private(set) var isLoadingRuns = false
    public private(set) var runsErrorMessage: String?
    /// False once the server answers 404: older servers keep recent output only.
    public private(set) var isHistorySupported = true
    public private(set) var selectedRun: CronRunSummary?
    public private(set) var selectedRunDetail: CronRunDetailResponse?
    public private(set) var isLoadingRunDetail = false
    public private(set) var runDetailErrorMessage: String?

    static let historyPageSize = 20
    private var runsOffset = 0
    private var historyGeneration = 0
    private var runDetailGeneration = 0
    private var jobRefreshGeneration = 0

    /// Shared with the task editor so its catalog loads use the same scope.
    public let client: APIClient

    public init(job: CronJob, runningElapsed: Double?, isRunning: Bool = false, server: URL, client: APIClient? = nil) {
        self.job = job
        self.runningElapsed = runningElapsed
        isListedRunning = isRunning
        self.client = client ?? APIClient(baseURL: server)
    }

    public var isRunning: Bool {
        runningElapsed != nil || isListedRunning
    }

    public func load() async {
        guard let jobID = job.jobId else {
            errorMessage = String(localized: "Missing job identifier.")
            return
        }

        isLoading = true
        errorMessage = nil
        lastError = nil
        defer { isLoading = false }

        // Optional endpoint: failure must not break the detail view, and a
        // nil result keeps the editor's free-text deliver fallback.
        async let deliveryOptionsResponse = try? client.cronDeliveryOptions()
        // History has its own error state so a failure leaves recent output usable.
        dismissRun()
        async let history: Void = loadRunHistory(reset: true)

        do {
            let response = try await client.cronOutput(jobID: jobID, limit: 5)
            outputs = response.outputs ?? []
        } catch where !APIError.isCancellation(error) {
            lastError = error
            errorMessage = error.localizedDescription
        } catch {
            // The screen left mid-read (TAL-205); that is not a failure.
        }

        deliveryOptions = await deliveryOptionsResponse?.platforms
        await history
    }

    /// Brings the job, its running state, recent output and history current without closing a run
    /// the user opened (TAL-435): the screen calls it on foreground return, cron events and its poll.
    public func refresh() async {
        guard let jobID = job.jobId else { return }
        async let statusResponse = try? client.cronStatus(jobID: jobID)
        async let jobRefresh: Void = refreshJob()
        async let outputResponse = try? client.cronOutput(jobID: jobID, limit: 5)
        async let history: Void = loadRunHistory(reset: true)

        if let status = await statusResponse {
            runningElapsed = status.running == true ? (status.elapsed ?? runningElapsed ?? 0) : nil
        }
        if let output = await outputResponse {
            outputs = output.outputs ?? []
        }
        await history
        await jobRefresh
    }

    public func refreshJob() async {
        guard let jobID = job.jobId else { return }
        let store = job.ownerProfile
        let wrappingGeneration = wrappingWriteGeneration
        jobRefreshGeneration += 1
        let generation = jobRefreshGeneration
        guard let response = try? await client.crons(),
              let latest = response.jobs?.first(where: { $0.jobId == jobID && (store == nil || $0.ownerProfile == store) }),
              generation == jobRefreshGeneration, wrappingGeneration == wrappingWriteGeneration,
              !isUpdatingResponseWrapping, !Task.isCancelled else { return }
        adopt(latest)
    }

    /// Loads the first page (`reset`) or appends the next one. A reset fences
    /// every in-flight page so a refresh never interleaves stale rows.
    public func loadRunHistory(reset: Bool = false) async {
        guard isHistorySupported, let jobID = job.jobId else { return }
        if reset {
            historyGeneration += 1
            runsOffset = 0
        } else if isLoadingRuns || !hasMoreRuns {
            return
        }
        let generation = historyGeneration
        let offset = runsOffset
        isLoadingRuns = true
        runsErrorMessage = nil
        defer {
            if generation == historyGeneration { isLoadingRuns = false }
        }

        do {
            let response = try await client.cronHistory(jobID: jobID, offset: offset, limit: Self.historyPageSize, jobStore: job.ownerProfile)
            guard generation == historyGeneration else { return }
            let page = (response.runs ?? []).filter { $0.filename?.isEmpty == false }
            runs = offset == 0 ? page : runs + page
            // The server slices by offset/limit before skipping unreadable files,
            // so the cursor must advance by the requested limit, not the returned row count.
            runsOffset = offset + Self.historyPageSize
            runsTotal = response.total
            hasMoreRuns = response.total.map { runsOffset < $0 } ?? !page.isEmpty
        } catch APIError.http(let statusCode, _) where statusCode == 404 {
            guard generation == historyGeneration else { return }
            isHistorySupported = false
        } catch {
            guard generation == historyGeneration, !APIError.isCancellation(error) else { return }
            runsErrorMessage = error.localizedDescription
        }
    }

    /// Repeats the failed request: a failed reset leaves the cursor at zero,
    /// a failed "load more" leaves it past the loaded rows.
    public func retryRunHistory() async {
        await loadRunHistory(reset: runsOffset == 0)
    }

    /// Reads one run's full output. Selecting another run fences the earlier response.
    public func loadRunDetail(_ run: CronRunSummary) async {
        guard let jobID = job.jobId, let filename = run.filename, !filename.isEmpty else { return }
        runDetailGeneration += 1
        let generation = runDetailGeneration
        selectedRun = run
        selectedRunDetail = nil
        runDetailErrorMessage = nil
        isLoadingRunDetail = true
        defer {
            if generation == runDetailGeneration { isLoadingRunDetail = false }
        }

        do {
            let response = try await client.cronRunDetail(jobID: jobID, filename: filename, jobStore: job.ownerProfile)
            guard generation == runDetailGeneration else { return }
            selectedRunDetail = response
        } catch {
            guard generation == runDetailGeneration, !APIError.isCancellation(error) else { return }
            runDetailErrorMessage = error.localizedDescription
        }
    }

    public func dismissRun() {
        runDetailGeneration += 1
        selectedRun = nil
        selectedRunDetail = nil
        runDetailErrorMessage = nil
        isLoadingRunDetail = false
    }

    public func clearActionError() {
        actionErrorMessage = nil
    }

    public func runNow() async -> Bool {
        var alreadyRunning = false
        let success = await mutateJob { jobID in
            let response = try await client.runCron(jobID: jobID)
            alreadyRunning = response.status == "already_running"
            return response
        }
        if success {
            runningElapsed = 0
        } else if alreadyRunning {
            // TAL-835: the server refused because the job runs, possibly in another process.
            isListedRunning = true
            actionErrorMessage = String(localized: "This task is already running.")
            lastMutation = job.jobId.map { .running(jobID: $0) }
        }
        return success
    }

    public func pause(reason: String? = nil) async -> Bool {
        let success = await mutateJob { jobID in
            try await client.pauseCron(jobID: jobID, reason: reason)
        }
        if success {
            runningElapsed = nil
        }
        return success
    }

    public func resume() async -> Bool {
        return await mutateJob { jobID in
            try await client.resumeCron(jobID: jobID)
        }
    }

    public func update(from draft: CronJobEditorDraft) async -> Bool {
        guard draft.validationMessage == nil else {
            actionErrorMessage = draft.validationMessage
            return false
        }

        let wrapping = job.responseWrapping == nil ? nil : draft.responseWrapping
        let saved = await mutateJob(responseWrapping: wrapping) { jobID in
            try await client.updateCron(
                jobID: jobID,
                prompt: draft.trimmedPrompt,
                schedule: draft.trimmedSchedule,
                name: draft.name.trimmingCharacters(in: .whitespacesAndNewlines),
                deliver: draft.deliver.trimmingCharacters(in: .whitespacesAndNewlines),
                skills: draft.skills,
                model: draft.model.trimmingCharacters(in: .whitespacesAndNewlines),
                provider: draft.provider.trimmingCharacters(in: .whitespacesAndNewlines),
                profile: draft.profile.trimmingCharacters(in: .whitespacesAndNewlines),
                toastNotifications: draft.toastNotifications,
                wrapResponse: wrapping
            )
        }
        // The editor closes optimistically when a wrapping edit is submitted.
        if draft.responseWrapping != nil {
            rejectedEditorDraft = saved ? nil : draft
        }
        return saved
    }

    /// A policy-only edit can save tasks whose script or skills replace a prompt.
    public func updateResponseWrapping(_ wrapping: CronResponseWrapping) async -> Bool {
        guard job.responseWrapping != nil else { return false }
        return await mutateJob(responseWrapping: wrapping) { jobID in
            try await client.updateCron(jobID: jobID, wrapResponse: wrapping)
        }
    }

    public func delete() async -> Bool {
        guard let jobID = job.jobId else {
            actionErrorMessage = String(localized: "Missing job identifier.")
            return false
        }

        isMutating = true
        actionErrorMessage = nil
        lastError = nil
        lastMutation = nil
        defer { isMutating = false }

        do {
            let response = try await client.deleteCron(jobID: jobID)
            guard response.ok != false else {
                actionErrorMessage = response.error ?? String(localized: "Could not delete task.")
                return false
            }

            lastMutation = .delete(jobID: jobID)
            return true
        } catch {
            lastError = error
            actionErrorMessage = error.localizedDescription
            return false
        }
    }

    /// Takes a live job record, with the server's running state (TAL-835).
    private func adopt(_ latest: CronJob) {
        job = latest
        optimisticResponseWrapping = nil
        isListedRunning = latest.running == true
    }

    private func mutateJob(
        responseWrapping: CronResponseWrapping? = nil,
        action: (String) async throws -> CronMutationResponse
    ) async -> Bool {
        guard !isMutating else { return false }
        guard let jobID = job.jobId else {
            actionErrorMessage = String(localized: "Missing job identifier.")
            return false
        }

        isMutating = true
        actionErrorMessage = nil
        lastError = nil
        lastMutation = nil
        if let responseWrapping {
            isUpdatingResponseWrapping = true
            wrappingWriteGeneration += 1
            optimisticResponseWrapping = responseWrapping
        }
        defer {
            if isUpdatingResponseWrapping {
                wrappingWriteGeneration += 1
                isUpdatingResponseWrapping = false
            }
            isMutating = false
        }

        do {
            let response = try await action(jobID)
            guard response.ok != false else {
                if responseWrapping != nil { optimisticResponseWrapping = nil }
                actionErrorMessage = response.error ?? String(localized: "Could not update task.")
                return false
            }

            if let updatedJob = response.job {
                acceptMutation(updatedJob)
            } else if responseWrapping != nil {
                await reconcileWrappingWrite(jobID: jobID)
            }
            return true
        } catch {
            if let responseWrapping {
                if APIError.isDefinitiveWriteFailure(error) {
                    optimisticResponseWrapping = nil
                } else {
                    let latest = await reconcileWrappingWrite(jobID: jobID)
                    if latest?.responseWrapping == responseWrapping { return true }
                }
            }
            lastError = error
            actionErrorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    private func reconcileWrappingWrite(jobID: String) async -> CronJob? {
        guard let jobs = try? await client.crons().jobs else { return nil }
        guard let latest = jobs.first(where: { $0.jobId == jobID }) else {
            optimisticResponseWrapping = nil
            return nil
        }
        acceptMutation(latest)
        return latest
    }

    private func acceptMutation(_ latest: CronJob) {
        adopt(latest)
        lastMutation = .upsert(latest)
    }
}
