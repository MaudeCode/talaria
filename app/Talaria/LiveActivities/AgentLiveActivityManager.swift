@preconcurrency import ActivityKit
import Foundation
import TalariaKit
import UIKit

@MainActor
final class AgentLiveActivityManager: AgentLiveActivityManaging {
    static let shared = AgentLiveActivityManager()

    private let minimumUpdateInterval: TimeInterval
    private let now: () -> Date
    private let updateActivity: ((AgentRunActivityAttributes.ContentState) -> Void)?
    private let setInterimAssistant: (String, AgentRunActivityAttributes.ContentState) -> AgentRunActivityAttributes.ContentState
    private var activity: Activity<AgentRunActivityAttributes>?
    private(set) var currentState: AgentRunActivityAttributes.ContentState?
    private(set) var currentSessionID: String?
    private(set) var currentStreamID: String?
    private var currentPublisherURL: URL?
    // StreamID of the run whose SSE is live in THIS process right now: set when the
    // coordinator (re)connects (`start`), cleared the moment it suspends/hits trouble
    // (`markStale`) or finalizes (`end`/`reset`). The orphan reconciler skips it so a
    // server status poll that briefly reports "inactive" — the window between the
    // server finishing and the on-device `.done` arriving — can't finalize a stream
    // the foreground coordinator still owns. A terminated run starts from a fresh
    // singleton (nothing tracked), so the #246 orphan fix is unaffected. (PR #266 #3)
    private(set) var activeConnectedStreamID: String?
    private var responsePrefix = (text: "", isFull: false)
    private var lastSentUpdateAt: Date?
    private var lastSentState: AgentRunActivityAttributes.ContentState?
    static let staleContentInterval: TimeInterval = 300
    private var pendingUpdateTask: Task<Void, Never>?
    // The stale write markStale defers while the relay registers this activity.
    private var deferredStaleTask: Task<Void, Never>?
    private var deferredStaleBackgroundTask = UIBackgroundTaskIdentifier.invalid
    private var updateGeneration = 0
    private var lifecycleGeneration = 0
    private let relayRegistration: PerSessionRelayActivityRegistration
    /// How long markStale keeps the last state while the relay registers the activity.
    static let relayHandoffLimit: Duration = .seconds(10)
    /// Times the update throttle and the relay handoff limit.
    private let clock: any Clock<Duration>
    /// TAL-2858: Talk mode's state while it runs, its chat ("" until its first turn creates the session) and when it
    /// started, which the activity's timer counts from. Talk mode and the chat's turns share one activity.
    private(set) var talk: TalkModeState?
    private var talkMuted = false
    private var talkSessionID: String?
    private var talkStartedAt: Date?

    init(
        minimumUpdateInterval: TimeInterval = 1.5,
        now: @escaping () -> Date = Date.init,
        relayRegistration: PerSessionRelayActivityRegistration = PerSessionRelayActivityRegistration(),
        clock: any Clock<Duration> = ContinuousClock(),
        updateActivity: ((AgentRunActivityAttributes.ContentState) -> Void)? = nil,
        setInterimAssistant: @escaping (String, AgentRunActivityAttributes.ContentState) -> AgentRunActivityAttributes.ContentState = {
            AgentRunActivityStateReducer.settingInterimAssistant($0, on: $1)
        }
    ) {
        self.minimumUpdateInterval = minimumUpdateInterval
        self.now = now
        self.relayRegistration = relayRegistration
        self.clock = clock
        self.updateActivity = updateActivity
        self.setInterimAssistant = setInterimAssistant
    }

    func armAggregateForLocalWork(sessionID: String, sessionTitle: String, publisherURL: URL) {
        TalariaAggregateLiveActivityManager.shared.armForLocalWork(
            sessionID: sessionID,
            sessionTitle: sessionTitle,
            publisherURL: publisherURL
        )
    }

    func start(sessionID: String, sessionTitle: String, streamID: String?, publisherURL: URL, startedAt: Date = Date()) {
        let normalizedSessionID = sessionID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalizedSessionID.isEmpty else { return }
        let normalizedStreamID = AgentLiveActivityReusePolicy.normalizedStreamID(streamID)
        currentPublisherURL = TalariaRelayClient.originURL(publisherURL)
        // A live SSE connection now owns this stream's completion (PR #266 #3).
        activeConnectedStreamID = normalizedStreamID

        if currentSessionID == normalizedSessionID,
           currentStreamID == normalizedStreamID,
           currentState?.isFinal == false {
            updateCurrentState { state in
                AgentRunActivityAttributes.ContentState(
                    sessionID: state.sessionID,
                    sessionTitle: state.sessionTitle,
                    status: state.status,
                    currentActivity: state.currentActivity,
                    responseExcerpt: state.responseExcerpt,
                    // Earliest known start wins: the reused activity may have
                    // started from a discovery stamp before the coordinator
                    // learned the server's earlier `pending_started_at`.
                    startedAt: min(state.startedAt, startedAt),
                    updatedAt: Date(),
                    isStale: false,
                    isFinal: false,
                    errorSummary: nil
                )
            }
            return
        }

        // A turn in Talk mode's chat joins its activity rather than replacing it.
        if talk != nil, talkSessionID == normalizedSessionID || talkSessionID?.isEmpty == true {
            talkSessionID = normalizedSessionID
            currentSessionID = normalizedSessionID
            currentStreamID = normalizedStreamID
            responsePrefix = (text: "", isFull: false)
            bindTalkActivityToCurrentStream()
            let startedAt = talkStartedAt ?? startedAt
            updateCurrentState { state in
                var next = AgentRunActivityStateReducer.initialState(
                    sessionID: normalizedSessionID, sessionTitle: sessionTitle, startedAt: startedAt, updatedAt: Date()
                )
                // The last reply stays until this turn's first words replace it.
                next.responseExcerpt = state.responseExcerpt
                return next
            }
            return
        }

        pendingUpdateTask?.cancel()
        pendingUpdateTask = nil
        cancelDeferredStale()
        relayRegistration.cancelObservation()
        responsePrefix = (text: "", isFull: false)
        currentSessionID = normalizedSessionID
        currentStreamID = normalizedStreamID
        let state = AgentRunActivityStateReducer.initialState(
            sessionID: normalizedSessionID,
            sessionTitle: sessionTitle,
            startedAt: startedAt,
            updatedAt: Date()
        )
        currentState = state
        lastSentUpdateAt = nil
        lastSentState = nil
        let lifecycle = nextLifecycleGeneration()
        _ = nextUpdateGeneration()

        if let updateActivity {
            updateActivity(state)
            recordSentUpdate(state)
            return
        }

        guard TalariaLiveActivityMode.current == .perSession else {
            activity = nil
            return
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            activity = nil
            return
        }

        let publisherURL = currentPublisherURL
        Task { [weak self, lifecycle, publisherURL] in
            await self?.requestOrUpdateActivity(
                sessionID: normalizedSessionID,
                streamID: normalizedStreamID,
                sessionTitle: state.sessionTitle,
                state: state,
                lifecycle: lifecycle,
                publisherURL: publisherURL
            )
        }
    }

    func refreshForCurrentMode() async {
        switch TalariaLiveActivityMode.current {
        case .allRunning:
            // Talk mode keeps its activity in either mode.
            guard talk == nil else { return }
            pendingUpdateTask?.cancel()
            pendingUpdateTask = nil
            _ = nextLifecycleGeneration()
            _ = nextUpdateGeneration()
            let endingActivity = activity
            activity = nil
            if let endingActivity, !AgentLiveActivityReusePolicy.preservesCompletedActivity(
                isFinal: endingActivity.content.state.isFinal,
                relayPublisherID: endingActivity.attributes.relayPublisherID
            ) {
                await endingActivity.end(nil, dismissalPolicy: .immediate)
                unregisterRelayInBackground(
                    activityID: endingActivity.id,
                    fallbackCredentials: TalariaRelayConfigurationStore.load()
                )
            }
        case .perSession:
            guard let state = currentState,
                  !state.isFinal,
                  let currentSessionID else { return }
            let lifecycle = nextLifecycleGeneration()
            await requestOrUpdateActivity(
                sessionID: currentSessionID,
                streamID: currentStreamID,
                sessionTitle: state.sessionTitle,
                state: state,
                lifecycle: lifecycle,
                // Relay never drives a Talk mode activity.
                publisherURL: talk == nil ? currentPublisherURL : nil
            )
        }
    }

    func disconnectRelayRegistration(preserveCompleted: Bool = false) async {
        let credentials = TalariaRelayConfigurationStore.load()
        for retained in Activity<AgentRunActivityAttributes>.activities where retained.attributes.relayPublisherID != nil {
            if preserveCompleted && retained.content.state.isFinal { continue }
            await retained.end(nil, dismissalPolicy: .immediate)
            await relayRegistration.unregister(activityID: retained.id, fallbackCredentials: credentials)
        }
        if let activityID = relayRegistration.activityID {
            await relayRegistration.unregister(activityID: activityID)
        } else {
            relayRegistration.reset()
        }
    }

    func update(_ event: AgentLiveActivityEvent) {
        guard currentState != nil else { return }

        switch event {
        case .sessionTitle(let title):
            updateCurrentState { state in
                AgentRunActivityStateReducer.updatingSessionTitle(title, state: state)
            }
        case .token(let text):
            guard !text.isEmpty else { return }
            guard !responsePrefix.isFull else {
                updateCurrentState(immediate: false) { state in
                    AgentRunActivityStateReducer.continuingAssistant(on: state)
                }
                return
            }
            responsePrefix = AgentRunActivitySanitizer.responsePrefix(responsePrefix.text + text)
            updateCurrentState(immediate: false) { state in
                setInterimAssistant(responsePrefix.text, state)
            }
        case .interimAssistant(let text):
            let excerpt = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !excerpt.isEmpty else { return }
            if responsePrefix.text.isEmpty {
                responsePrefix = AgentRunActivitySanitizer.responsePrefix(excerpt)
            }
            updateCurrentState { state in
                setInterimAssistant(excerpt, state)
            }
        case .clearResponseExcerpt:
            responsePrefix = (text: "", isFull: false)
            updateCurrentState { state in
                AgentRunActivityStateReducer.clearingResponseExcerpt(state: state)
            }
        case .reasoning(let text):
            updateCurrentState { state in
                AgentRunActivityStateReducer.reasoning(text, state: state)
            }
        case .toolStarted(let tool):
            updateCurrentState { state in
                AgentRunActivityStateReducer.toolStarted(tool, state: state)
            }
        case .toolCompleted(let tool):
            updateCurrentState { state in
                AgentRunActivityStateReducer.toolCompleted(tool, state: state)
            }
        case .waitingForApproval(let headID, let text, let tool):
            updateCurrentState { state in
                // A phase-only update keeps the approval already shown, with its text and call.
                let keeps = headID == nil && state.status == .waitingForApproval
                return AgentRunActivityStateReducer.waitingForApproval(
                    state: state,
                    approvalHeadID: keeps ? state.approvalHeadID : headID,
                    approvalText: keeps ? state.approvalText : text,
                    tool: keeps ? state.currentTool : tool
                )
            }
        case .waitingForClarification:
            updateCurrentState { state in
                AgentRunActivityStateReducer.waitingForClarification(state: state)
            }
        case .promptSettled:
            updateCurrentState { state in
                AgentRunActivityStateReducer.promptSettled(state: state)
            }
        case .planProgress(let completed, let total, let sessionID):
            // An unchanged count leaves the content as it is, so no update reaches ActivityKit.
            updateCurrentState { state in
                AgentRunActivityStateReducer.settingPlanProgress(completed: completed, total: total, sessionID: sessionID, state: state)
            }
        case .workerCount(let count, let sessionID):
            updateCurrentState { state in
                AgentRunActivityStateReducer.settingWorkerCount(count, sessionID: sessionID, state: state)
            }
        }
    }

    func markStale() {
        // Suspended / troubled: the live SSE no longer owns completion, so the
        // stream is eligible for server-truth reconciliation again (PR #266 #3).
        activeConnectedStreamID = nil
        guard currentState?.isFinal == false else { return }

        // A relay-backed activity stays live: the relay's pushes own freshness
        // once it confirms the activity, so queued foreground writes must not
        // land after them (TAL-836).
        guard let handoff = relayRegistration.handoff else {
            writeStaleState()
            return
        }
        pendingUpdateTask?.cancel()
        pendingUpdateTask = nil
        _ = nextUpdateGeneration()
        if case .pending(let activityID) = handoff {
            deferStaleUntilRelayHandoff(activityID: activityID)
        }
    }

    func end(status: AgentRunActivityStatus, activity activityLine: String, errorSummary: String? = nil) {
        // The run is finalizing — drop the live-connection claim (PR #266 #3).
        activeConnectedStreamID = nil
        guard let currentState else { return }

        // In Talk mode the turn ends but the activity stays for the next one.
        if talk != nil {
            currentStreamID = nil
            responsePrefix = (text: "", isFull: false)
            updateCurrentState { state in
                AgentRunActivityStateReducer.final(status: status, activity: activityLine, state: state, errorSummary: errorSummary)
            }
            return
        }

        pendingUpdateTask?.cancel()
        pendingUpdateTask = nil
        cancelDeferredStale()

        let finalState = AgentRunActivityStateReducer.final(
            status: status,
            activity: activityLine,
            state: currentState,
            errorSummary: errorSummary
        )
        self.currentState = finalState
        let endingActivity = activity
        let endingSessionID = currentSessionID
        let endingStreamID = currentStreamID
        let lifecycle = nextLifecycleGeneration()
        _ = nextUpdateGeneration()
        activity = nil

        Task { [weak self, endingActivity, lifecycle] in
            await self?.endActivity(
                endingActivity,
                with: finalState,
                status: status,
                endingSessionID: endingSessionID,
                endingStreamID: endingStreamID,
                lifecycle: lifecycle
            )
        }
    }

    func showTalk(_ next: TalkModeState?, muted: Bool = false, sessionID: String?, sessionTitle: String) {
        guard let next else { return endTalk() }
        let sessionID = sessionID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        talkMuted = muted
        if talk != nil {
            talk = next
            // Coalesced: a burst of state changes reaches ActivityKit once per update interval.
            updateCurrentState(immediate: false) { $0 }
            return
        }
        talk = next
        talkSessionID = sessionID
        if let currentState, !currentState.isFinal, !sessionID.isEmpty, currentSessionID == sessionID {
            // Talk mode joins the chat's running turn. The App drives the activity from now on, so Relay's pushes,
            // which carry no Talk mode, stop.
            talkStartedAt = currentState.startedAt
            if let relayActivityID = relayRegistration.activityID {
                unregisterRelayInBackground(activityID: relayActivityID, fallbackCredentials: TalariaRelayConfigurationStore.load())
            }
            updateCurrentState { $0 }
            return
        }
        startTalkActivity(sessionID: sessionID, sessionTitle: sessionTitle)
    }

    /// Ends Talk mode activities a terminated process left behind; no Talk mode outlives its process. The manager's own
    /// activity is skipped: a turn still running keeps it, and its Talk row goes with the turn's next update.
    func endLeftoverTalkActivities() async {
        guard talk == nil else { return }
        for leftover in Activity<AgentRunActivityAttributes>.activities
        where leftover.content.state.talk != nil && leftover.id != activity?.id {
            await leftover.end(nil, dismissalPolicy: .immediate)
        }
    }

    func orphanedActivities() -> [OrphanedLiveActivity] {
        let all = Activity<AgentRunActivityAttributes>.activities
        // Every non-final persisted activity is a candidate. We deliberately do
        // NOT exclude `currentStreamID` here: that in-memory flag goes stale when
        // a run ends without the manager being told (e.g. the app froze in the
        // background and came back with the stream untracked), which left the
        // activity stuck on "running" with nothing to finalize it (#246). The
        // caller gates purely on the server's status instead, which is ground
        // truth — a genuinely live run reports active=true and is left alone.
        let result: [OrphanedLiveActivity] = all.compactMap { activity in
            guard let streamID = Self.candidate(for: activity).streamID else { return nil }
            let state = activity.content.state
            guard state.isFinal == false else { return nil }
            // Skip a stream whose SSE is live in this process right now: the
            // foreground coordinator owns its completion and a transient server
            // "inactive" must not let us finalize it early. Cleared on suspend/end, so
            // a genuinely stuck orphan is never excluded here. (PR #266 #3)
            guard streamID != activeConnectedStreamID else { return nil }
            return OrphanedLiveActivity(
                streamID: streamID,
                sessionID: state.sessionID,
                updatedAt: state.updatedAt,
                sessionTitle: state.sessionTitle
            )
        }
        return result
    }

    @discardableResult
    func endOrphanedActivity(
        streamID: String,
        status: AgentRunActivityStatus,
        activity activityLine: String
    ) async -> Bool {
        guard let normalized = AgentLiveActivityReusePolicy.normalizedStreamID(streamID) else { return false }

        var didEndRunningActivity = false
        for persisted in Activity<AgentRunActivityAttributes>.activities
        where Self.candidate(for: persisted).streamID == normalized {
            guard persisted.content.state.isFinal == false else { continue }

            let finalState = AgentRunActivityStateReducer.final(
                status: status,
                activity: activityLine,
                state: persisted.content.state
            )
            let fallbackCredentials = TalariaRelayConfigurationStore.load()
            if AgentLiveActivityReusePolicy.preservesCompletedActivity(
                isFinal: finalState.isFinal, relayPublisherID: persisted.attributes.relayPublisherID
            ) {
                await persisted.update(ActivityContent(state: finalState, staleDate: nil))
                didEndRunningActivity = true
                continue
            }
            // `end(content:)` sets the final content directly and there is no
            // intervening render delay here, so a preceding `update` is redundant
            // (PR #266 review).
            await persisted.end(
                ActivityContent(state: finalState, staleDate: nil),
                dismissalPolicy: dismissalPolicy(for: status)
            )
            unregisterRelayInBackground(
                activityID: persisted.id,
                fallbackCredentials: fallbackCredentials
            )
            didEndRunningActivity = true
        }

        // Clear stale in-memory tracking if this was the stream the manager still
        // thought it was driving, so a new run in the same session starts clean.
        if normalized == currentStreamID {
            reset()
        }

        return didEndRunningActivity
    }

    func reconcileAcknowledgedCompletions(
        _ completions: [TalariaRelayClient.Completion], credentials: TalariaRelayCredentials,
        viewedPublisherURL: URL, viewedSessionID: String, through viewedAt: Date
    ) async {
        guard let publisherID = TalariaRelayClient.originURL(viewedPublisherURL)?.absoluteString else { return }
        for activity in Activity<AgentRunActivityAttributes>.activities {
            guard TalariaRelayConfigurationStore.load() == credentials else { return }
            let candidate = Self.candidate(for: activity)
            let matches = completions.contains { AgentLiveActivityReusePolicy.completion($0.row, matches: candidate) }
            let viewedCompletion = AgentLiveActivityReusePolicy.isViewedCompletion(
                state: activity.content.state, publisherID: activity.attributes.relayPublisherID,
                viewedPublisherID: publisherID, viewedSessionID: viewedSessionID, through: viewedAt
            )
            guard matches || viewedCompletion else { continue }
            await activity.end(nil, dismissalPolicy: .immediate)
            let tracksCompletedStream = candidate.streamID != nil
                && currentStreamID == candidate.streamID
                && currentSessionID == activity.attributes.sessionID
                && currentPublisherURL?.absoluteString == activity.attributes.relayPublisherID
            if self.activity?.id == activity.id || tracksCompletedStream { reset() }
            await relayRegistration.unregister(activityID: activity.id, fallbackCredentials: credentials)
        }
    }
}

private extension AgentLiveActivityManager {
    /// Talk mode's own activity, until a turn joins it. Relay never drives it.
    func startTalkActivity(sessionID: String, sessionTitle: String) {
        pendingUpdateTask?.cancel()
        pendingUpdateTask = nil
        cancelDeferredStale()
        relayRegistration.cancelObservation()
        responsePrefix = (text: "", isFull: false)
        let startedAt = now()
        talkStartedAt = startedAt
        currentSessionID = sessionID
        currentStreamID = nil
        currentPublisherURL = nil
        activeConnectedStreamID = nil
        let state = AgentRunActivityStateReducer.talking(talk, muted: talkMuted, state: AgentRunActivityAttributes.ContentState(
            sessionID: sessionID, sessionTitle: sessionTitle, status: .responding, currentActivity: "",
            startedAt: startedAt, updatedAt: startedAt
        ))
        currentState = state
        lastSentUpdateAt = nil
        lastSentState = nil
        let lifecycle = nextLifecycleGeneration()
        _ = nextUpdateGeneration()

        if let updateActivity {
            updateActivity(state)
            recordSentUpdate(state)
            return
        }
        // Talk mode shows in either Live Activity mode: the all-sessions activity has no Mute or End.
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            activity = nil
            return
        }
        Task { [weak self, lifecycle] in
            await self?.requestOrUpdateActivity(
                sessionID: sessionID, streamID: nil, sessionTitle: state.sessionTitle, state: state,
                lifecycle: lifecycle, publisherURL: nil
            )
        }
    }

    /// The turn in Talk mode's chat owns Talk mode's activity, so that turn's end reaches it: `endActivity` acts only on
    /// an activity bound to the ending stream.
    func bindTalkActivityToCurrentStream() {
        guard let activity, Self.candidate(for: activity).streamID != currentStreamID else { return }
        AgentLiveActivityReusePolicy.bindStream(
            currentStreamID, toActivityID: activity.id,
            liveActivityIDs: Set(Activity<AgentRunActivityAttributes>.activities.map(\.id))
        )
    }

    /// A turn still running keeps the activity as its own; otherwise Talk mode owned it, and it goes at once.
    func endTalk() {
        guard talk != nil else { return }
        talk = nil
        talkMuted = false
        talkSessionID = nil
        talkStartedAt = nil
        if currentStreamID != nil, currentState != nil {
            updateCurrentState { AgentRunActivityStateReducer.talking(nil, muted: false, state: $0) }
            return
        }
        let ending = activity
        reset()
        guard let ending else { return }
        Task { await ending.end(nil, dismissalPolicy: .immediate) }
    }
    private func requestOrUpdateActivity(
        sessionID: String,
        streamID: String?,
        sessionTitle: String,
        state: AgentRunActivityAttributes.ContentState,
        lifecycle: Int,
        publisherURL: URL?
    ) async {
        guard lifecycle == lifecycleGeneration else { return }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            return
        }

        do {
            let relayContext = PerSessionRelayContext.make(for: publisherURL)
            let existingActivities = Activity<AgentRunActivityAttributes>.activities
            let reusableID = AgentLiveActivityReusePolicy.reusableActivityID(
                in: existingActivities.map(Self.candidate(for:)),
                sessionID: sessionID,
                streamID: streamID,
                publisherID: relayContext?.publisherID,
                registeredActivityID: relayRegistration.activityID
            )
            let reusableActivity = existingActivities.first { $0.id == reusableID }

            for staleActivity in existingActivities {
                if let reusableActivity, staleActivity.id == reusableActivity.id {
                    continue
                }

                if AgentLiveActivityReusePolicy.preservesCompletedActivity(
                    isFinal: staleActivity.content.state.isFinal,
                    relayPublisherID: staleActivity.attributes.relayPublisherID
                ) { continue }
                await staleActivity.end(nil, dismissalPolicy: .immediate)
                unregisterRelayInBackground(
                    activityID: staleActivity.id,
                    fallbackCredentials: relayContext?.credentials
                )
            }
            guard lifecycle == lifecycleGeneration else { return }

            if let existing = reusableActivity {
                activity = existing
                // A retained completion restarts in place for the session's next run (TAL-192).
                if Self.candidate(for: existing).streamID != streamID {
                    AgentLiveActivityReusePolicy.bindStream(
                        streamID, toActivityID: existing.id,
                        liveActivityIDs: Set(existingActivities.map(\.id))
                    )
                }
                if let relayContext {
                    relayRegistration.observe(
                        activity: existing,
                        context: relayContext,
                        sessionID: sessionID,
                        streamID: streamID
                    )
                }
                let latestState = currentState ?? state
                recordSentUpdate(latestState)
                await existing.update(
                    ActivityContent(state: latestState, staleDate: staleDate(for: latestState))
                )
                return
            }

            let attributes = AgentRunActivityAttributes(
                sessionID: sessionID,
                sessionTitle: sessionTitle,
                streamID: streamID,
                startedAt: state.startedAt,
                relayPublisherID: relayContext?.publisherID
            )
            let requestedActivity = try Activity.request(
                attributes: attributes,
                content: ActivityContent(state: state, staleDate: staleDate(for: state)),
                pushType: relayContext == nil ? nil : .token
            )
            // A run or Talk mode that ended while this request was on its way leaves nothing behind.
            guard lifecycle == lifecycleGeneration else {
                await requestedActivity.end(nil, dismissalPolicy: .immediate)
                return
            }
            activity = requestedActivity
            // A turn that joined Talk mode while its activity was on its way owns it now.
            if talk != nil { bindTalkActivityToCurrentStream() }
            if let relayContext {
                relayRegistration.observe(
                    activity: requestedActivity,
                    context: relayContext,
                    sessionID: sessionID,
                    streamID: streamID
                )
            }
            recordSentUpdate(state)
            if let latestState = currentState, latestState != state {
                recordSentUpdate(latestState)
                await requestedActivity.update(
                    ActivityContent(state: latestState, staleDate: staleDate(for: latestState))
                )
            }
        } catch {
            activity = nil
        }
    }

    private func writeStaleState() {
        guard currentState?.isFinal == false else { return }
        updateCurrentState { state in
            AgentRunActivityStateReducer.stale(state: state)
        }
    }

    /// Keeps the last state while the relay registers `activityID`, inside a
    /// background task, and writes the stale state only if the handoff fails,
    /// times out, or no background time is granted. Any newer write cancels it.
    private func deferStaleUntilRelayHandoff(activityID: String) {
        guard deferredStaleTask == nil else { return }
        deferredStaleTask = Task { [weak self, relayRegistration, clock] in
            let confirmed = await relayRegistration.awaitRegistration(
                activityID: activityID, limit: Self.relayHandoffLimit, clock: clock
            )
            guard !Task.isCancelled else { return }
            self?.finishDeferredStale(writeStale: !confirmed)
        }
        deferredStaleBackgroundTask = UIApplication.shared.beginBackgroundTask(
            withName: "Live Activity relay handoff"
        ) { [weak self] in
            MainActor.assumeIsolated { self?.finishDeferredStale(writeStale: true) }
        }
        if deferredStaleBackgroundTask == .invalid {
            finishDeferredStale(writeStale: true)
        }
    }

    private func finishDeferredStale(writeStale: Bool) {
        cancelDeferredStale()
        if writeStale { writeStaleState() }
    }

    private func cancelDeferredStale() {
        deferredStaleTask?.cancel()
        deferredStaleTask = nil
        if deferredStaleBackgroundTask != .invalid {
            UIApplication.shared.endBackgroundTask(deferredStaleBackgroundTask)
            deferredStaleBackgroundTask = .invalid
        }
    }

    private func updateCurrentState(
        immediate: Bool = true,
        _ transform: (AgentRunActivityAttributes.ContentState) -> AgentRunActivityAttributes.ContentState
    ) {
        cancelDeferredStale()
        guard let currentState else { return }

        var updatedState = transform(currentState)
        if talk != nil { updatedState = AgentRunActivityStateReducer.talking(talk, muted: talkMuted, state: updatedState) }
        let changed = !updatedState.hasSameContent(as: currentState)
        self.currentState = updatedState

        guard activity != nil || updateActivity != nil else { return }
        guard changed || heartbeatIsDue(for: updatedState) else { return }
        if !changed {
            updatedState.updatedAt = now()
            self.currentState = updatedState
        }
        scheduleUpdate(updatedState, immediate: immediate)
    }

    private func scheduleUpdate(
        _ state: AgentRunActivityAttributes.ContentState,
        immediate: Bool
    ) {
        let now = now()
        if immediate || lastSentUpdateAt == nil || now.timeIntervalSince(lastSentUpdateAt!) >= minimumUpdateInterval {
            pendingUpdateTask?.cancel()
            pendingUpdateTask = nil
            let generation = nextUpdateGeneration()
            Task { [weak self, generation] in
                await self?.sendUpdate(state, staleDate: self?.staleDate(for: state), generation: generation)
            }
            return
        }

        guard pendingUpdateTask == nil else { return }

        let delay = max(0, minimumUpdateInterval - now.timeIntervalSince(lastSentUpdateAt!))
        pendingUpdateTask = Task { [weak self, clock] in
            try? await clock.sleep(for: .seconds(delay))
            await MainActor.run {
                guard let self, !Task.isCancelled, let currentState = self.currentState else { return }
                self.pendingUpdateTask = nil
                let generation = self.nextUpdateGeneration()
                Task { [weak self, generation] in
                    await self?.sendUpdate(
                        currentState,
                        staleDate: self?.staleDate(for: currentState),
                        generation: generation
                    )
                }
            }
        }
    }

    private func sendUpdate(
        _ state: AgentRunActivityAttributes.ContentState,
        staleDate: Date?,
        generation: Int
    ) async {
        guard generation == updateGeneration else { return }
        if let lastSentState, state.hasSameContent(as: lastSentState), !heartbeatIsDue(for: state) { return }
        guard activity != nil || updateActivity != nil else { return }
        recordSentUpdate(state)
        if let updateActivity {
            updateActivity(state)
        } else if let activity {
            await activity.update(ActivityContent(state: state, staleDate: staleDate))
        }
    }

    private func recordSentUpdate(_ state: AgentRunActivityAttributes.ContentState) {
        lastSentState = state
        lastSentUpdateAt = now()
    }

    private func heartbeatIsDue(for state: AgentRunActivityAttributes.ContentState) -> Bool {
        guard !state.isFinal else { return false }
        guard let lastSentUpdateAt else { return true }
        return now().timeIntervalSince(lastSentUpdateAt) >= staleInterval(for: state)
    }

    private func staleInterval(for state: AgentRunActivityAttributes.ContentState) -> TimeInterval {
        state.isStale ? 90 : Self.staleContentInterval
    }

    private func endActivity(
        _ endingActivity: Activity<AgentRunActivityAttributes>?,
        with finalState: AgentRunActivityAttributes.ContentState,
        status: AgentRunActivityStatus,
        endingSessionID: String?,
        endingStreamID: String?,
        lifecycle: Int
    ) async {
        guard let endingActivity else {
            resetIfStillCurrent(endingSessionID: endingSessionID, finalState: finalState)
            return
        }
        // The session's next run restarted this card; the finished run no longer owns it.
        guard Self.candidate(for: endingActivity).streamID == endingStreamID else { return }

        let policy = dismissalPolicy(for: status)
        let fallbackCredentials = TalariaRelayConfigurationStore.load()

        await endingActivity.update(ActivityContent(state: finalState, staleDate: nil))
        if AgentLiveActivityReusePolicy.preservesCompletedActivity(
            isFinal: finalState.isFinal, relayPublisherID: endingActivity.attributes.relayPublisherID
        ) {
            // A finished run remains addressable by the relay until acknowledgement.
            resetIfStillCurrent(endingSessionID: endingSessionID, finalState: finalState)
            return
        }
        if status == .complete {
            try? await Task.sleep(nanoseconds: 600_000_000)
        }

        if lifecycle != lifecycleGeneration {
            await endingActivity.end(nil, dismissalPolicy: .immediate)
        } else {
            await endingActivity.end(
                ActivityContent(state: finalState, staleDate: nil),
                dismissalPolicy: policy
            )
            resetIfStillCurrent(endingSessionID: endingSessionID, finalState: finalState)
        }
        unregisterRelayInBackground(
            activityID: endingActivity.id,
            fallbackCredentials: fallbackCredentials
        )
    }

    private func unregisterRelayInBackground(
        activityID: String,
        fallbackCredentials: TalariaRelayCredentials?
    ) {
        Task { [weak self, fallbackCredentials] in
            await self?.relayRegistration.unregister(
                activityID: activityID,
                fallbackCredentials: fallbackCredentials
            )
        }
    }

    private func dismissalPolicy(for status: AgentRunActivityStatus) -> ActivityUIDismissalPolicy {
        switch status {
        case .complete:
            .after(Date().addingTimeInterval(300))
        case .failed, .cancelled:
            .after(Date().addingTimeInterval(30))
        default:
            .default
        }
    }

    private func staleDate(for state: AgentRunActivityAttributes.ContentState) -> Date? {
        // #246: keep the widget looking current longer so a suspended run doesn't
        // get the dimmed "stale" treatment within seconds. The system-rendered
        // elapsed timer keeps ticking regardless of this window.
        state.isFinal ? nil : now().addingTimeInterval(staleInterval(for: state))
    }

    private func reset() {
        activity = nil
        currentState = nil
        currentSessionID = nil
        currentStreamID = nil
        currentPublisherURL = nil
        activeConnectedStreamID = nil
        responsePrefix = (text: "", isFull: false)
        lastSentUpdateAt = nil
        lastSentState = nil
        pendingUpdateTask?.cancel()
        pendingUpdateTask = nil
        cancelDeferredStale()
        relayRegistration.reset()
        _ = nextLifecycleGeneration()
        _ = nextUpdateGeneration()
    }

    private func nextUpdateGeneration() -> Int {
        updateGeneration += 1
        return updateGeneration
    }

    private func nextLifecycleGeneration() -> Int {
        lifecycleGeneration += 1
        return lifecycleGeneration
    }

    static func candidate(for activity: Activity<AgentRunActivityAttributes>) -> AgentLiveActivityReusePolicy.Candidate {
        AgentLiveActivityReusePolicy.Candidate(
            id: activity.id,
            sessionID: activity.attributes.sessionID,
            streamID: AgentLiveActivityReusePolicy.effectiveStreamID(
                activityID: activity.id, attributeStreamID: activity.attributes.streamID
            ),
            isFinal: activity.content.state.isFinal,
            relayPublisherID: activity.attributes.relayPublisherID
        )
    }

    private func resetIfStillCurrent(
        endingSessionID: String?,
        finalState: AgentRunActivityAttributes.ContentState
    ) {
        guard currentSessionID == endingSessionID,
              currentState == finalState else {
            return
        }

        reset()
    }
}
