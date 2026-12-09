import Foundation
import Observation

public enum CronJobListMutation: Equatable, Sendable {
    case upsert(CronJob)
    case delete(jobID: String)
    /// Run-now found the job already running, possibly in another process (TAL-835).
    case running(jobID: String)
}

@MainActor
@Observable
public final class TasksViewModel {
    private var loadGeneration = 0
    /// The newest load whose result reached the model; an older load that settles later is dropped.
    private var appliedLoadGeneration = 0
    private var loadsInFlight = 0
    public private(set) var jobs: [CronJob] = []
    private(set) var runningJobs: [String: Double] = [:]
    /// Jobs the last live list reports running (TAL-835), including runs another process such as the gateway
    /// scheduler owns, which the status poll cannot see. Never read from the cache.
    private var listedRunningJobs: Set<String> = []
    /// TAL-810: listed cron stores whose scheduler skips every run until the store is writable again.
    public private(set) var unwritableStores: [CronStoreHealth] = []
    /// TAL-3064: whether the connected server accepts per-task `notify_on_success` and `notify_on_failure` fields.
    public private(set) var supportsNotificationControls = false
    /// Server-provided deliver targets; `nil` while unknown or when the
    /// endpoint is unavailable (the editor then falls back to free text).
    public private(set) var deliveryOptions: [CronDeliveryOption]?
    /// Each job's latest completion in server order. The view loads it beside
    /// `load()` so an older server or a feed failure never blocks jobs, and a
    /// failed reload keeps the last good feed.
    public private(set) var recentCompletions: [CronRecentCompletion] = []
    public private(set) var isLoading = false
    public private(set) var isMutating = false
    public private(set) var errorMessage: String?
    public private(set) var actionErrorMessage: String?
    public private(set) var lastError: Error?
    /// Whether the new-task editor is up. Kept here so the list presents it while its New Task button sits in either
    /// split view column (TAL-1528).
    public var isPresentingCreateTask = false

    private var recentCompletionsGeneration = 0
    /// A pre-TAL-601 server omits `ordered`, so its jobs are sorted here. Delete the fallback once every supported server ships the field.
    private var sortsLocally = false

    /// Shared with the task editor so its catalog loads use the same scope.
    public let client: APIClient
    private let responseCache: ResponseCache?

    public init(server: URL, client: APIClient? = nil, responseCache: ResponseCache? = nil) {
        self.client = client ?? APIClient(baseURL: server)
        self.responseCache = responseCache
        // The last jobs show at once (TAL-437); running state is never cached, it goes stale too fast.
        if let cached = responseCache?.entry(ResponseCache.Kind.crons).load(CronJobsResponse.self) {
            setJobs(from: cached)
        }
    }

    public func load() async {
        // The view model outlives its screen (TAL-643): a rebuilt screen starts a new load while
        // the old one may still be in flight, so an older load never overwrites a newer one's result.
        // A cancelled load settles nothing: a task page pushed over the list awaits its own load while
        // the list's newer `.task` load is cancelled as the list leaves.
        loadGeneration += 1
        let generation = loadGeneration
        loadsInFlight += 1
        isLoading = true
        errorMessage = nil
        lastError = nil
        defer {
            loadsInFlight -= 1
            isLoading = loadsInFlight > 0
        }

        do {
            async let jobsResponse = client.crons(caching: responseCache?.entry(ResponseCache.Kind.crons))
            async let statusResponse = client.cronStatus()
            // Optional endpoint: failure must not break the task list, and a
            // nil result keeps the editor's free-text deliver fallback.
            async let deliveryOptionsResponse = try? client.cronDeliveryOptions()

            let (jobsResult, statusResult) = try await (jobsResponse, statusResponse)
            let deliveryOptions = await deliveryOptionsResponse?.platforms
            guard generation > appliedLoadGeneration else { return }
            appliedLoadGeneration = generation
            errorMessage = nil
            lastError = nil
            runningJobs = statusResult.runningJobs ?? [:]
            listedRunningJobs = Set((jobsResult.jobs ?? []).filter { $0.running == true }.compactMap(\.jobId))
            setJobs(from: jobsResult)
            self.deliveryOptions = deliveryOptions
        } catch {
            guard generation > appliedLoadGeneration, !APIError.isCancellation(error) else { return }
            appliedLoadGeneration = generation
            lastError = error
            errorMessage = error.localizedDescription
        }
    }

    /// A reload fences every in-flight feed request so a slow earlier response
    /// cannot overwrite a newer one. Rows keep the server's order.
    public func loadRecentCompletions() async {
        recentCompletionsGeneration += 1
        let generation = recentCompletionsGeneration
        guard let response = try? await client.cronRecentCompletions(),
              generation == recentCompletionsGeneration else { return }
        recentCompletions = response.completions
    }

    /// The job a completion row opens, by job ID only. `nil` leaves the row
    /// without navigation.
    public func job(for completion: CronRecentCompletion) -> CronJob? {
        jobs.first { $0.jobId == completion.jobId }
    }

    public func runningElapsed(for job: CronJob) -> Double? {
        guard let jobID = job.jobId else { return nil }
        return runningJobs[jobID]
    }

    public func isRunning(_ job: CronJob) -> Bool {
        guard let jobID = job.jobId else { return false }
        return runningJobs[jobID] != nil || listedRunningJobs.contains(jobID)
    }

    public func clearActionError() {
        actionErrorMessage = nil
    }

    public func create(from draft: CronJobEditorDraft) async -> Bool {
        guard draft.validationMessage == nil else {
            actionErrorMessage = draft.validationMessage
            return false
        }

        isMutating = true
        actionErrorMessage = nil
        lastError = nil
        defer { isMutating = false }

        do {
            let response = try await client.createCron(
                prompt: draft.trimmedPrompt,
                schedule: draft.trimmedSchedule,
                name: draft.trimmedName,
                deliver: draft.trimmedDeliver,
                skills: draft.skills,
                model: draft.trimmedModel,
                provider: draft.trimmedProvider,
                profile: draft.trimmedProfile,
                toastNotifications: draft.toastNotifications,
                notifyOnSuccess: draft.notifyOnSuccess,
                notifyOnFailure: draft.notifyOnFailure
            )

            guard response.ok != false else {
                actionErrorMessage = response.error ?? String(localized: "Could not create task.")
                return false
            }

            if let job = response.job {
                apply(.upsert(job))
            } else {
                await load()
            }
            return true
        } catch {
            lastError = error
            actionErrorMessage = error.localizedDescription
            return false
        }
    }

    public func apply(_ mutation: CronJobListMutation) {
        switch mutation {
        case .upsert(let job):
            upsert(job)
        case .delete(let jobID):
            jobs.removeAll { $0.jobId == jobID }
            runningJobs.removeValue(forKey: jobID)
            listedRunningJobs.remove(jobID)
        case .running(let jobID):
            listedRunningJobs.insert(jobID)
        }
    }

    public var activeRunningCount: Int {
        listedRunningJobs.union(runningJobs.keys).count
    }

    private func upsert(_ job: CronJob) {
        let matchingIndex: Int?
        if let jobID = job.jobId {
            matchingIndex = jobs.firstIndex { $0.jobId == jobID }
        } else if let name = job.name {
            matchingIndex = jobs.firstIndex { $0.jobId == nil && $0.name == name }
        } else {
            matchingIndex = nil
        }

        // A mutation's job comes from the live server, so its `running` is current (TAL-835).
        if let jobID = job.jobId, let running = job.running {
            if running { listedRunningJobs.insert(jobID) } else { listedRunningJobs.remove(jobID) }
        }
        if let index = matchingIndex {
            jobs[index] = job
        } else {
            jobs.append(job)
        }
        if sortsLocally { jobs.sort(by: sortJobs) }
    }

    private func setJobs(from response: CronJobsResponse) {
        sortsLocally = response.ordered != true
        jobs = sortsLocally ? (response.jobs ?? []).sorted(by: sortJobs) : response.jobs ?? []
        unwritableStores = response.unwritableStores
        supportsNotificationControls = response.notificationControlsSupported == true
            || jobs.contains { $0.notifyOnSuccess != nil || $0.notifyOnFailure != nil }
    }

    private func sortJobs(_ left: CronJob, _ right: CronJob) -> Bool {
        if isRunning(left) != isRunning(right) {
            return isRunning(left)
        }

        switch (left.nextRunAt?.date, right.nextRunAt?.date) {
        case let (leftDate?, rightDate?):
            return leftDate < rightDate
        case (.some, nil):
            return true
        case (nil, .some):
            return false
        case (nil, nil):
            return left.displayName.localizedCaseInsensitiveCompare(right.displayName) == .orderedAscending
        }
    }
}
