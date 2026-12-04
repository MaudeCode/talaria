import XCTest
@testable import Talaria
@testable import TalariaKit

// The members of LiveActivityTests that need the App host; the rest run in TalariaKitTests (TAL-399).
@MainActor
final class LiveActivityTests: XCTestCase {
    func testRelayDeviceRegistrationSendsTheUpdateAlertPreference() async throws {
        let defaults = UserDefaults.ephemeral("RelayDeviceRegistration")
        defaults.set("0123456789abcdef", forKey: TalariaRelayNotifications.pushTokenKey)

        let requests = LockedTestValue<[[String: Bool]]>([])
        let scope = MockURLProtocol.register { request in
            guard request.httpMethod == "PUT", request.url?.path == "/v1/devices/update-test" else {
                return apiTestJSONResponse("{}", statusCode: 404, for: request)
            }
            let data = try XCTUnwrap(apiTestBodyData(from: request))
            let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            requests.value.append(try XCTUnwrap(body["preferences"] as? [String: Bool]))
            return apiTestJSONResponse(#"{"ok":true}"#, for: request)
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MockURLProtocol.self]
        configuration.httpAdditionalHeaders = [MockURLProtocol.scopeHeader: scope]
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        let client = TalariaRelayClient(credentials: TalariaRelayCredentials(
            baseURL: URL(string: "https://relay.test")!, deviceID: "update-test", userID: "test-user",
            appleUserID: "test-apple-id", sessionToken: "test-token", expiresAt: .distantFuture
        ), session: session)

        try await client.configureDevice(defaults: defaults)
        defaults.set(true, forKey: "talariaRelay.updateAvailableAlertsEnabled")
        try await client.configureDevice(defaults: defaults)

        XCTAssertEqual(requests.value.map { $0["notifyOnUpdateAvailable"] }, [false, true])
        XCTAssertEqual(requests.value.map { $0["notificationsEnabled"] }, [false, true],
                       "Update alerts also work when the other alert families are off")
    }

    func testFullExcerptSkipsNormalizationAndActivityUpdatesForTwoThousandTokens() async throws {
        try await assertFullExcerptSkipsFurtherTokens(
            initialToken: String(repeating: "a", count: 141), tailToken: " more",
            expectedExcerpt: String(repeating: "a", count: 137) + "..."
        )
    }

    func testCombiningMarkExcerptSkipsNormalizationAndActivityUpdates() async throws {
        try await assertFullExcerptSkipsFurtherTokens(
            initialToken: "e" + String(repeating: "\u{301}", count: 20_000), tailToken: "\u{301}"
        )
    }

    private func assertFullExcerptSkipsFurtherTokens(
        initialToken: String, tailToken: String, expectedExcerpt: String? = nil
    ) async throws {
        var normalizationRequests = 0
        var updates: [AgentRunActivityAttributes.ContentState] = []
        let excerptDelivered = expectation(description: "Full excerpt delivered")
        let manager = AgentLiveActivityManager(
            minimumUpdateInterval: 0,
            updateActivity: {
                updates.append($0)
                if updates.count == 2 { excerptDelivered.fulfill() }
            },
            setInterimAssistant: { text, state in
                normalizationRequests += 1
                return AgentRunActivityStateReducer.settingInterimAssistant(text, on: state)
            }
        )
        manager.start(
            sessionID: "prefix-fixture", sessionTitle: "Prefix fixture", streamID: "prefix-stream",
            publisherURL: URL(string: "https://fixture.example")!
        )
        manager.update(.token(initialToken))
        await fulfillment(of: [excerptDelivered], timeout: 5)
        let fullState = try XCTUnwrap(manager.currentState)
        if let expectedExcerpt { XCTAssertEqual(fullState.responseExcerpt, expectedExcerpt) }
        XCTAssertTrue(fullState.responseExcerpt.hasSuffix("..."))
        XCTAssertLessThanOrEqual(fullState.responseExcerpt.unicodeScalars.count, 1_024)
        let initialNormalizations = normalizationRequests
        let initialUpdates = updates.count

        for _ in 0..<2_000 {
            manager.update(.token(tailToken))
            await Task.yield()
        }
        for _ in 0..<10 { await Task.yield() }

        // Each reducer request executes normalizedSingleLine; none should reach it after the cut.
        XCTAssertEqual(normalizationRequests - initialNormalizations, 0, "Full excerpts must skip normalization")
        XCTAssertEqual(updates.count - initialUpdates, 0, "Full excerpts must not request ActivityKit updates")
        XCTAssertEqual(manager.currentState, fullState)
    }

    func testUnchangedContentOnlyRefreshesAtStaleInterval() async throws {
        var clock = Date(timeIntervalSince1970: 1_800_000_000)
        var updates: [AgentRunActivityAttributes.ContentState] = []
        let refreshed = expectation(description: "Stale-content heartbeat")
        let manager = AgentLiveActivityManager(
            minimumUpdateInterval: 0, now: { clock },
            updateActivity: {
                updates.append($0)
                if updates.count == 2 { refreshed.fulfill() }
            }
        )
        manager.start(
            sessionID: "heartbeat-fixture", sessionTitle: "Heartbeat", streamID: "heartbeat-stream",
            publisherURL: URL(string: "https://fixture.example")!
        )
        clock += AgentLiveActivityManager.staleContentInterval - 1
        manager.update(.sessionTitle("Heartbeat"))
        for _ in 0..<10 { await Task.yield() }
        XCTAssertEqual(updates.count, 1, "A timestamp-only change must not push an update")
        clock += 1
        manager.update(.sessionTitle("Heartbeat"))
        await fulfillment(of: [refreshed], timeout: 5)
        XCTAssertEqual(updates.count, 2)
        XCTAssertEqual(updates.last?.updatedAt, clock)
    }

    /// TAL-1422: each change of the server's plan or worker count pushes one update; a repeat of the same counts, or
    /// counts of another chat, push nothing.
    func testRepeatedUnchangedWorkCountsPushNoActivityUpdate() async throws {
        let clock = Date(timeIntervalSince1970: 1_800_000_000)
        var updates: [AgentRunActivityAttributes.ContentState] = []
        let manager = AgentLiveActivityManager(minimumUpdateInterval: 0, now: { clock }, updateActivity: { updates.append($0) })
        manager.start(
            sessionID: "counts-fixture", sessionTitle: "Counts", streamID: "counts-stream",
            publisherURL: URL(string: "https://fixture.example")!
        )
        let settle = { for _ in 0..<10 { await Task.yield() } }
        await settle()
        let initial = updates.count
        // Back-to-back writes coalesce into one push, so each change settles before the next.
        manager.update(.planProgress(completed: 1, total: 3, sessionID: "counts-fixture"))
        await settle()
        manager.update(.workerCount(2, sessionID: "counts-fixture"))
        await settle()
        XCTAssertEqual(updates.count, initial + 2)
        for _ in 0..<5 {
            manager.update(.planProgress(completed: 1, total: 3, sessionID: "counts-fixture"))
            manager.update(.workerCount(2, sessionID: "counts-fixture"))
            manager.update(.workerCount(7, sessionID: "another-chat"))
        }
        await settle()
        XCTAssertEqual(updates.count, initial + 2, "Unchanged counts must not request ActivityKit updates")
        manager.update(.workerCount(0, sessionID: "counts-fixture"))
        await settle()
        XCTAssertEqual(updates.count, initial + 3)
        XCTAssertEqual(updates.last?.workCounts?.text, AgentRunWorkCounts(planCompleted: 1, planTotal: 3, workerCount: nil)?.text)
    }

    /// TAL-1422: the counts' wording comes from the App's catalog, with plural forms in every shipped language.
    func testWorkCountsAreLocalizedWithPluralForms() throws {
        XCTAssertEqual(AgentRunWorkCounts(planCompleted: 2, planTotal: 5, workerCount: 1)?.text, "Plan 2/5 · 1 worker")
        XCTAssertEqual(AgentRunWorkCounts(planCompleted: nil, planTotal: nil, workerCount: 3)?.accessibilityLabel, "3 workers running")
        for (language, one, many, plan) in [
            ("de", "1 Worker", "5 Worker", "Plan 2/5"), ("ru", "1 исполнитель", "5 исполнителей", "План 2/5"), ("ja", "ワーカー 1", "ワーカー 5", "計画 2/5"),
        ] {
            let bundle = try XCTUnwrap(Bundle.main.path(forResource: language, ofType: "lproj").flatMap(Bundle.init(path:)), language)
            // The locale picks the plural category, as it does on a phone set to that language.
            let locale = Locale(identifier: language)
            XCTAssertEqual(String(localized: "\(1) workers", bundle: bundle, locale: locale), one, language)
            XCTAssertEqual(String(localized: "\(5) workers", bundle: bundle, locale: locale), many, language)
            XCTAssertEqual(String(localized: "Plan \(2)/\(5)", bundle: bundle, locale: locale), plan, language)
        }
    }

    func testFullExcerptPreservesPhaseChangesAndResets() async throws {
        var updates: [AgentRunActivityAttributes.ContentState] = []
        let resumed = expectation(description: "Token resumes the writing phase")
        var waitingForResume = false
        let manager = AgentLiveActivityManager(
            minimumUpdateInterval: 0,
            updateActivity: {
                updates.append($0)
                if waitingForResume && $0.status == .responding { resumed.fulfill() }
            }
        )
        let publisher = URL(string: "https://fixture.example")!
        manager.start(sessionID: "phase-fixture", sessionTitle: "Phases", streamID: "phase-stream", publisherURL: publisher)
        manager.update(.token(String(repeating: "x", count: 141)))
        let excerpt = manager.currentState?.responseExcerpt
        manager.update(.toolStarted(AgentRunActivityTool(kind: "shell", target: "fixture", done: false)))
        XCTAssertEqual(manager.currentState?.status, .runningCommand)
        manager.update(.toolCompleted(AgentRunActivityTool(kind: "shell", target: "fixture", done: true)))
        XCTAssertEqual(manager.currentState?.currentActivity, "Processing result")
        waitingForResume = true
        manager.update(.token(" invisible tail"))
        await fulfillment(of: [resumed], timeout: 5)
        waitingForResume = false
        XCTAssertEqual(manager.currentState?.currentActivity, "Writing response")
        XCTAssertEqual(updates.last?.responseExcerpt, excerpt)
        manager.markStale()
        manager.update(.token(" resumes freshness"))
        XCTAssertEqual(manager.currentState?.isStale, false)

        manager.update(.clearResponseExcerpt)
        manager.update(.token("New reply"))
        XCTAssertEqual(manager.currentState?.responseExcerpt, "New reply")
        manager.start(sessionID: "phase-fixture", sessionTitle: "Phases", streamID: "next-stream", publisherURL: publisher)
        manager.update(.interimAssistant("Interim"))
        manager.update(.token(" reply"))
        XCTAssertEqual(manager.currentState?.responseExcerpt, "Interim reply")
    }

    func testStreamingPrefixPreservesWhitespaceAndExactLimit() {
        let manager = AgentLiveActivityManager(updateActivity: { _ in })
        manager.start(
            sessionID: "spacing-fixture", sessionTitle: "Spacing", streamID: "spacing-stream",
            publisherURL: URL(string: "https://fixture.example")!
        )
        for token in ["  hello", "\n\t", "world"] { manager.update(.token(token)) }
        XCTAssertEqual(manager.currentState?.responseExcerpt, "hello world")
        manager.update(.clearResponseExcerpt)
        manager.update(.token(String(repeating: "a", count: 140)))
        manager.update(.token("   "))
        XCTAssertEqual(manager.currentState?.responseExcerpt, String(repeating: "a", count: 140))
        manager.update(.token("b"))
        XCTAssertEqual(manager.currentState?.responseExcerpt, String(repeating: "a", count: 137) + "...")
    }

    func testAggregateStaleWindowLeavesPriorityFiveDeliveryMargin() {
        XCTAssertEqual(TalariaAggregateLiveActivityManager.staleInterval, 10 * 60)
    }

    // #246 follow-up (PR #266 #3): the orphan reconciler must defer to a stream
    // whose SSE is live in this process. The manager tracks that ownership via the
    // lifecycle calls the coordinator already makes — set on `start`, cleared on
    // `markStale` (suspend/trouble) and `end` (finalize) — and
    // `orphanedActivities()` skips the tracked stream. This verifies the
    // ownership lifecycle directly (the ActivityKit-backed list isn't reachable in
    // unit tests, but the gate it consults is).
    @MainActor
    func testActiveConnectedStreamIDTracksLiveConnectionLifecycle() {
        let manager = AgentLiveActivityManager()

        // A live SSE connection claims the stream so the reconciler leaves it alone.
        manager.start(
            sessionID: "session-1",
            sessionTitle: "Title",
            streamID: "stream-abc",
            publisherURL: URL(string: "https://fixture.example")!
        )
        XCTAssertEqual(manager.activeConnectedStreamID, "stream-abc")

        // Suspension / transport trouble releases the claim — the suspended stream is
        // eligible for server-truth reconciliation again.
        manager.markStale()
        XCTAssertNil(manager.activeConnectedStreamID)

        // Reconnecting the same stream re-claims it.
        manager.start(
            sessionID: "session-1",
            sessionTitle: "Title",
            streamID: "stream-abc",
            publisherURL: URL(string: "https://fixture.example")!
        )
        XCTAssertEqual(manager.activeConnectedStreamID, "stream-abc")

        // Finalizing the run releases the claim.
        manager.end(status: .complete, activity: "Response complete")
        XCTAssertNil(manager.activeConnectedStreamID)
    }

    func testManagerKeepsEarliestStartAcrossSameRunReattach() throws {
        let manager = AgentLiveActivityManager()
        let publisherURL = URL(string: "https://fixture.example")!
        let discovered = Date(timeIntervalSince1970: 1_700_000_000)

        manager.start(sessionID: "session-1", sessionTitle: "Title", streamID: "stream-1", publisherURL: publisherURL, startedAt: discovered)
        XCTAssertEqual(manager.currentState?.startedAt, discovered)
        // A backdated run start must not backdate the activity's freshness: the
        // orphan reconciler keys its notification window on `updatedAt`.
        XCTAssertGreaterThan(try XCTUnwrap(manager.currentState?.updatedAt), discovered)

        // A later seed on the same run cannot move the timer forward.
        manager.start(sessionID: "session-1", sessionTitle: "Title", streamID: "stream-1", publisherURL: publisherURL, startedAt: discovered.addingTimeInterval(20))
        XCTAssertEqual(manager.currentState?.startedAt, discovered)

        // An earlier server start sharpens it.
        let serverStart = discovered.addingTimeInterval(-40)
        manager.start(sessionID: "session-1", sessionTitle: "Title", streamID: "stream-1", publisherURL: publisherURL, startedAt: serverStart)
        XCTAssertEqual(manager.currentState?.startedAt, serverStart)

        // A different run takes its own start.
        manager.start(sessionID: "session-1", sessionTitle: "Title", streamID: "stream-2", publisherURL: publisherURL, startedAt: discovered)
        XCTAssertEqual(manager.currentState?.startedAt, discovered)
        manager.end(status: .complete, activity: "Response complete")
    }

    func testAggregateModeStillTracksTheCurrentStreamForModeChanges() {
        let previous = UserDefaults.standard.string(forKey: TalariaLiveActivityMode.storageKey)
        UserDefaults.standard.set(
            TalariaLiveActivityMode.allRunning.rawValue,
            forKey: TalariaLiveActivityMode.storageKey
        )
        defer {
            if let previous {
                UserDefaults.standard.set(previous, forKey: TalariaLiveActivityMode.storageKey)
            } else {
                UserDefaults.standard.removeObject(forKey: TalariaLiveActivityMode.storageKey)
            }
        }

        let manager = AgentLiveActivityManager()
        manager.start(
            sessionID: "session-1",
            sessionTitle: "Title",
            streamID: "stream-1",
            publisherURL: URL(string: "https://fixture.example")!
        )
        manager.update(.reasoning("Still tracked while aggregate mode renders"))

        XCTAssertEqual(manager.activeConnectedStreamID, "stream-1")
        manager.end(status: .complete, activity: "Response complete")
        XCTAssertNil(manager.activeConnectedStreamID)
    }

    // TAL-836: a relay-backed activity stays live while the relay owns or is
    // registering for it; markStale writes the stale state only without a relay.
    private let handoffClock = ManualTestClock()

    private func relayHandoffFixture(
        minimumUpdateInterval: TimeInterval = 0
    ) -> (AgentLiveActivityManager, PerSessionRelayActivityRegistration, () -> [AgentRunActivityAttributes.ContentState]) {
        let registration = PerSessionRelayActivityRegistration()
        var updates: [AgentRunActivityAttributes.ContentState] = []
        let manager = AgentLiveActivityManager(
            minimumUpdateInterval: minimumUpdateInterval, relayRegistration: registration, clock: handoffClock,
            updateActivity: { updates.append($0) }
        )
        manager.start(
            sessionID: "relay-session", sessionTitle: "Relay", streamID: "relay-stream",
            publisherURL: URL(string: "https://fixture.example")!
        )
        registration.beginHandoff(activityID: "relay-activity")
        return (manager, registration, { updates })
    }

    private func yieldToPendingTasks() async {
        for _ in 0..<20 { await Task.yield() }
    }

    /// Moves the manager's clock past the relay handoff limit and every throttle delay.
    private func advancePastTheHandoffLimit() async {
        await handoffClock.advance(by: AgentLiveActivityManager.relayHandoffLimit + .seconds(1))
        await yieldToPendingTasks()
    }

    func testConfirmedRelayHandoffSendsNoStaleState() async {
        let (manager, registration, updates) = relayHandoffFixture()
        registration.settleHandoff(activityID: "relay-activity", confirmed: true)
        manager.markStale()
        await yieldToPendingTasks()
        XCTAssertFalse(updates().contains(where: \.isStale), "The relay owns freshness once it confirms the activity")
        XCTAssertNil(manager.activeConnectedStreamID)
    }

    func testPendingRelayHandoffThatSucceedsSendsNoStaleState() async throws {
        let (manager, registration, updates) = relayHandoffFixture(minimumUpdateInterval: 0.1)
        manager.update(.token("Queued behind the throttle"))
        manager.markStale()
        await yieldToPendingTasks()
        XCTAssertFalse(updates().contains(where: \.isStale), "A pending handoff keeps the last state")
        XCTAssertNil(manager.activeConnectedStreamID)
        registration.settleHandoff(activityID: "relay-activity", confirmed: true)
        await advancePastTheHandoffLimit()
        XCTAssertEqual(updates().count, 1, "A queued foreground write must not overwrite the relay's content")
    }

    func testPendingRelayHandoffThatFailsSendsOneStaleState() async {
        let (manager, registration, updates) = relayHandoffFixture()
        manager.markStale()
        await yieldToPendingTasks()
        XCTAssertFalse(updates().contains(where: \.isStale))
        registration.settleHandoff(activityID: "relay-activity", confirmed: false)
        await yieldToPendingTasks()
        XCTAssertEqual(updates().filter(\.isStale).count, 1)
    }

    func testPendingRelayHandoffPastTheLimitSendsOneStaleState() async throws {
        let (manager, _, updates) = relayHandoffFixture()
        manager.markStale()
        await yieldToPendingTasks()
        XCTAssertFalse(updates().contains(where: \.isStale))
        await advancePastTheHandoffLimit()
        XCTAssertEqual(updates().filter(\.isStale).count, 1)
    }

    func testStartDuringRelayHandoffCancelsTheDeferredStaleState() async throws {
        let (manager, _, updates) = relayHandoffFixture()
        manager.markStale()
        manager.start(
            sessionID: "relay-session", sessionTitle: "Relay", streamID: "relay-stream",
            publisherURL: URL(string: "https://fixture.example")!
        )
        await advancePastTheHandoffLimit()
        XCTAssertFalse(updates().contains(where: \.isStale), "start must cancel the deferred stale write")
    }

    func testMarkStaleWithoutRelaySendsStaleStateImmediately() async {
        var updates: [AgentRunActivityAttributes.ContentState] = []
        let manager = AgentLiveActivityManager(minimumUpdateInterval: 0, updateActivity: { updates.append($0) })
        manager.start(
            sessionID: "local-session", sessionTitle: "Local", streamID: "local-stream",
            publisherURL: URL(string: "https://fixture.example")!
        )
        manager.markStale()
        XCTAssertEqual(manager.currentState?.isStale, true)
        XCTAssertNil(manager.activeConnectedStreamID)
        await yieldToPendingTasks()
        XCTAssertEqual(updates.filter(\.isStale).count, 1)
    }

    // MARK: - TAL-2858: Talk mode on the run activity

    private let talkServer = URL(string: "https://fixture.example")!

    /// Talk mode starts its own activity; a turn in its chat joins it, and the turn's end keeps it live for the next
    /// one. Ending Talk mode removes it.
    func testATurnJoinsTalkModesActivityAndItsEndKeepsItLive() async throws {
        var updates: [AgentRunActivityAttributes.ContentState] = []
        let manager = AgentLiveActivityManager(minimumUpdateInterval: 0, updateActivity: { updates.append($0) })
        manager.showTalk(.listening, sessionID: nil, sessionTitle: "New chat")
        let talkStart = try XCTUnwrap(updates.first?.startedAt)
        XCTAssertEqual(updates.map(\.talk), [.listening])

        manager.showTalk(.thinking, sessionID: nil, sessionTitle: "New chat")
        manager.start(sessionID: "talk-session", sessionTitle: "New chat", streamID: "turn-1", publisherURL: talkServer)
        manager.end(status: .complete, activity: "Response complete")
        await yieldToPendingTasks()

        let between = try XCTUnwrap(manager.currentState)
        XCTAssertEqual(between.sessionID, "talk-session")
        XCTAssertEqual(between.talk, .thinking)
        XCTAssertFalse(between.isFinal, "The activity stays for the next turn")
        XCTAssertEqual(between.startedAt, talkStart, "One timer counts the whole conversation")
        XCTAssertEqual(updates.last, between)

        manager.showTalk(nil, sessionID: "talk-session", sessionTitle: "New chat")
        XCTAssertNil(manager.currentState, "Ending Talk mode removes its activity")
    }

    /// Talk mode started during a turn shows on that turn's activity; ending it while the turn runs leaves the turn's
    /// activity as it was.
    func testTalkModeJoinsARunningTurnsActivityAndLeavesItToTheTurn() async throws {
        var updates: [AgentRunActivityAttributes.ContentState] = []
        let manager = AgentLiveActivityManager(minimumUpdateInterval: 0, updateActivity: { updates.append($0) })
        let runStart = Date(timeIntervalSince1970: 1_800_000_000)
        manager.start(sessionID: "run-session", sessionTitle: "Run", streamID: "turn-1", publisherURL: talkServer, startedAt: runStart)

        manager.showTalk(.listening, sessionID: "run-session", sessionTitle: "Run")
        await yieldToPendingTasks()
        XCTAssertEqual(updates.last?.talk, .listening)
        XCTAssertEqual(updates.last?.startedAt, runStart)

        manager.showTalk(nil, sessionID: "run-session", sessionTitle: "Run")
        await yieldToPendingTasks()
        XCTAssertEqual(manager.currentStreamID, "turn-1")
        XCTAssertNil(manager.currentState?.talk)
        XCTAssertEqual(updates.last, manager.currentState)
    }

    /// States that change within one update interval reach ActivityKit once, as the latest.
    func testTalkModeStatesWithinAnIntervalCoalesceIntoOneUpdate() async throws {
        let clock = ManualTestClock()
        var now = Date(timeIntervalSince1970: 1_800_000_000)
        var updates: [AgentRunActivityAttributes.ContentState] = []
        let manager = AgentLiveActivityManager(
            minimumUpdateInterval: 1.5, now: { now }, clock: clock, updateActivity: { updates.append($0) }
        )
        manager.showTalk(.listening, sessionID: "s1", sessionTitle: "Talk")
        manager.showTalk(.thinking, sessionID: "s1", sessionTitle: "Talk")
        manager.showTalk(.speaking, sessionID: "s1", sessionTitle: "Talk")
        let waiting = await awaitCondition { clock.sleeperCount > 0 }
        XCTAssertTrue(waiting)
        XCTAssertEqual(updates.map(\.talk), [.listening])

        now += 1.5
        await clock.advance(by: .seconds(1.5))
        let sent = await awaitCondition { updates.count == 2 }
        XCTAssertTrue(sent)
        XCTAssertEqual(updates.map(\.talk), [.listening, .speaking])
    }

    /// Mute and End reach the running session; once it ended they change nothing.
    func testMuteAndEndActOnTheRunningSessionOnly() async throws {
        let fixture = try FixtureApp(for: self)
        let chat = fixture.chatViewModel(try await fixture.session())
        let talk = TalkModeHostedDoubles.controller()
        TalkModeActivityIntent.controller = { talk }
        defer { TalkModeActivityIntent.controller = { .shared } }
        talk.start(in: chat, recognizer: ScriptedTalkCapture())

        _ = try await TalkModeActivityIntent(.mute).perform()
        XCTAssertEqual(talk.state, .muted)
        _ = try await TalkModeActivityIntent(.end).perform()
        XCTAssertFalse(talk.isActive)
        XCTAssertEqual(talk.endReason, .ended)

        _ = try await TalkModeActivityIntent(.mute).perform()
        XCTAssertFalse(talk.isActive)
        XCTAssertEqual(talk.state, .listening)
    }

    // MARK: - TAL-1463: Allow, Deny and Open on the Live Activity

    func testWaitingRunsOfferAllowAndDenyOrOpenAndRunningOffersNothing() throws {
        let publisher = "https://relay-publisher.example"
        let approval = AgentRunScenario.waiting.state
        let actions = try XCTUnwrap(LiveActivityRowActions(state: approval, publisherID: publisher))
        XCTAssertEqual(actions.kind, .approval(headID: AgentRunScenario.approvalHeadID, text: AgentRunScenario.approvalText))
        for answer in [RespondToApprovalIntent.Answer.allow, .deny] {
            let intent = actions.intent(answer, headID: AgentRunScenario.approvalHeadID)
            XCTAssertEqual(intent.sessionID, approval.sessionID)
            XCTAssertEqual(intent.publisherID, publisher)
            XCTAssertEqual(intent.approvalHeadID, AgentRunScenario.approvalHeadID)
            XCTAssertEqual(intent.answer, answer)
        }
        let input = AgentRunActivityStateReducer.waitingForClarification(state: approval)
        let running = AgentRunScenario.running.state
        func lockLabels(_ state: AgentRunActivityAttributes.ContentState) throws -> Set<String> {
            // Room to spare: a hosted window's safe area would otherwise take the height the choices need. Whether they
            // fit an activity's real size is `LiveActivityVisualReferenceTests`' concern.
            let lock = try hostWindow(AgentRunLockScreenView(state: state, publisherID: publisher), size: CGSize(width: 360, height: 400))
            return Set(HostedAccessibility.labels(in: lock))
        }
        func islandLabels(_ state: AgentRunActivityAttributes.ContentState) throws -> Set<String> {
            let island = try hostWindow(
                AgentRunExpandedIslandBottomView(state: state, publisherID: publisher), size: CGSize(width: 360, height: 400)
            )
            return Set(HostedAccessibility.labels(in: island))
        }
        func labels(_ state: AgentRunActivityAttributes.ContentState) throws -> Set<String> {
            try lockLabels(state).union(islandLabels(state))
        }
        for surface in [try lockLabels(approval), try islandLabels(approval)] {
            XCTAssertTrue(surface.isSuperset(of: ["Allow", "Deny", AgentRunScenario.approvalText]), "Allow sits beside what it runs: \(surface)")
            XCTAssertFalse(surface.contains("Open"), "\(surface)")
        }
        // A relay-driven activity names the approval but never shows what it runs: Deny, or Open to review it.
        var relayDriven = approval
        relayDriven.approvalText = nil
        let relayLabels = try labels(relayDriven)
        XCTAssertTrue(relayLabels.isSuperset(of: ["Deny", "Open"]), "\(relayLabels)")
        XCTAssertFalse(relayLabels.contains("Allow"), "\(relayLabels)")
        XCTAssertTrue(try labels(input).contains("Open"))
        XCTAssertTrue(try labels(input).isDisjoint(with: ["Allow", "Deny"]))
        XCTAssertTrue(try labels(running).isDisjoint(with: ["Allow", "Deny", "Open"]))
        XCTAssertTrue(try labels(AgentRunActivityStateReducer.stale(state: approval)).isSuperset(of: ["Allow", "Deny"]))
        // An approval the activity cannot name is reviewed in the chat, never answered blind.
        var unnamed = approval
        unnamed.approvalHeadID = nil
        XCTAssertTrue(try labels(unnamed).contains("Open"))
        XCTAssertTrue(try labels(unnamed).isDisjoint(with: ["Allow", "Deny"]))
    }

    func testAllowFromTheLiveActivityAnswersThePendingApprovalAndLeavesTheWaitingState() async throws {
        let fixture = try ApprovalAnswerFixture(in: self)

        _ = try await RespondToApprovalIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s1", approvalHeadID: "head-s1", answer: .allow).perform()

        XCTAssertEqual(fixture.requests.value, [["session_id": "s1", "choice": "once", "approval_id": "approval-s1"]])
        XCTAssertEqual(fixture.run.status, .thinking, "The run leaves waiting for approval at once")
        XCTAssertNil(fixture.run.errorSummary)
        XCTAssertEqual(fixture.aggregate.rows.map(\.phase), ["running", "waiting_for_approval"])
    }

    /// Nothing pending means the approval was answered elsewhere: nothing is sent and the rows stay answered.
    func testAnApprovalAlreadyAnsweredSendsNothing() async throws {
        let fixture = try ApprovalAnswerFixture(pendingBodies: ["{}"], in: self)

        _ = try await RespondToApprovalIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s1", approvalHeadID: "head-s1", answer: .allow).perform()

        XCTAssertEqual(fixture.requests.value, [])
        XCTAssertEqual(fixture.run.status, .thinking)
    }

    /// Another approval pending than the one the activity showed: nothing is answered and the rows ask for a review.
    func testAnotherPendingApprovalIsNeverAnswered() async throws {
        let fixture = try ApprovalAnswerFixture(pendingBodies: [#"{"pending":{"approval_id":"approval-b","head_id":"head-b"}}"#], in: self)

        _ = try await RespondToApprovalIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s1", approvalHeadID: "head-s1", answer: .allow).perform()

        XCTAssertEqual(fixture.requests.value, [], "Approval B was never shown, so it is not answered")
        XCTAssertEqual(fixture.run.status, .waitingForApproval)
        XCTAssertEqual(fixture.run.errorSummary, "This approval changed. Open Talaria to review it.")
    }

    func testRefusedDenyRestoresTheWaitingStateWithTheServersError() async throws {
        let fixture = try ApprovalAnswerFixture(responses: ["s1": (200, #"{"ok":false}"#)], in: self)

        async let deny = RespondToApprovalIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s1", approvalHeadID: "head-s1", answer: .deny).perform()
        await fixture.advancePastTheDenyWindow(in: self)
        _ = try await deny

        let error = "The server did not accept that response. The request is still waiting."
        XCTAssertEqual(fixture.requests.value, [["session_id": "s1", "choice": "deny", "approval_id": "approval-s1"]])
        XCTAssertEqual(fixture.updates.map(\.status), [.waitingForApproval, .thinking, .waitingForApproval], "Denied · Undo, optimistic, then rolled back")
        XCTAssertEqual(fixture.updates.map(\.isDenying), [true, nil, nil])
        XCTAssertEqual(fixture.run.status, .waitingForApproval)
        XCTAssertEqual(fixture.run.errorSummary, error)
        XCTAssertEqual(fixture.aggregate.rows.map(\.phase), ["waiting_for_approval", "waiting_for_approval"])
        XCTAssertEqual(fixture.aggregate.answerError, error)
        XCTAssertEqual(fixture.aggregate.subtitle, "2 waiting", "The server's subtitle stays")
    }

    /// TAL-1488: Deny reads "Denied · Undo" for five seconds, with Undo bound to the session, and is sent after that.
    func testDenyReadsDeniedUndoForTheWindowThenLeavesTheWaitingState() async throws {
        let fixture = try ApprovalAnswerFixture(in: self)

        async let deny = RespondToApprovalIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s1", approvalHeadID: "head-s1", answer: .deny).perform()
        let denying = await awaitCondition(timeout: 5) { fixture.run.isDenying == true }
        XCTAssertTrue(denying)
        XCTAssertEqual(fixture.aggregate.rows.map(\.isDenying), [true, nil], "Only the denied session's row")
        let actions = try XCTUnwrap(LiveActivityRowActions(state: fixture.run, publisherID: ApprovalAnswerFixture.publisher))
        XCTAssertEqual(actions.kind, .denying)
        XCTAssertEqual(actions.undoIntent.sessionID, "s1")
        XCTAssertEqual(actions.undoIntent.publisherID, ApprovalAnswerFixture.publisher)
        XCTAssertEqual(LiveActivityRowActions(row: fixture.aggregate.rows[0])?.kind, .denying)
        for view in [
            try hostWindow(AgentRunLockScreenView(state: fixture.run, publisherID: ApprovalAnswerFixture.publisher), size: CGSize(width: 360, height: 400)),
            try hostWindow(AgentRunExpandedIslandBottomView(state: fixture.run, publisherID: ApprovalAnswerFixture.publisher), size: CGSize(width: 360, height: 400)),
            try hostWindow(TalariaAggregateRows(state: fixture.aggregate, isStale: false, limit: 1, spacing: 5), size: CGSize(width: 360, height: 200)),
        ] {
            let labels = Set(HostedAccessibility.labels(in: view))
            XCTAssertTrue(labels.isSuperset(of: ["Denied", "Undo"]), "\(labels)")
            XCTAssertTrue(labels.isDisjoint(with: ["Allow", "Deny"]), "\(labels)")
        }

        XCTAssertEqual(fixture.requests.value, [], "Nothing is sent while Denied shows")
        await fixture.advancePastTheDenyWindow(in: self)
        _ = try await deny
        XCTAssertEqual(fixture.requests.value, [["session_id": "s1", "choice": "deny", "approval_id": "approval-s1"]])
        XCTAssertEqual(fixture.run.status, .thinking)
        XCTAssertNil(fixture.run.isDenying)
        XCTAssertEqual(fixture.aggregate.rows.map(\.phase), ["running", "waiting_for_approval"])
        XCTAssertEqual(fixture.aggregate.rows.map(\.isDenying), [nil, nil])
    }

    /// TAL-1488: Undo inside the window sends nothing and the rows wait for approval again, with Allow and Deny.
    func testUndoOnTheLiveActivityRestoresTheWaitingStateAndSendsNothing() async throws {
        let fixture = try ApprovalAnswerFixture(in: self)
        let waiting = fixture.run

        async let deny = RespondToApprovalIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s1", approvalHeadID: "head-s1", answer: .deny).perform()
        let denying = await awaitCondition(timeout: 5) { fixture.run.isDenying == true }
        XCTAssertTrue(denying)
        await fixture.awaitDenyWindow(in: self)
        _ = try await UndoDenialIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s1").perform()
        await fixture.advancePastTheDenyWindow(in: self)
        _ = try await deny

        XCTAssertEqual(fixture.requests.value, [])
        XCTAssertEqual(fixture.run, waiting)
        XCTAssertEqual(fixture.aggregate.rows.map(\.phase), ["waiting_for_approval", "waiting_for_approval"])
        XCTAssertEqual(fixture.aggregate.rows.map(\.isDenying), [nil, nil])
        XCTAssertEqual(LiveActivityRowActions(state: fixture.run, publisherID: nil)?.kind, .approval(headID: "head-s1", text: nil))
    }

    /// Two rows answered at once: the refused one rolls back alone and the other keeps its answer.
    func testARefusedRowRollsBackWithoutUndoingAnotherRowsAnswer() async throws {
        let fixture = try ApprovalAnswerFixture(responses: ["s1": (200, #"{"ok":false}"#)], holdsRespondFor: "s1", in: self)

        // s1's answer reaches the server and waits there while s2 is answered in full.
        async let first = RespondToApprovalIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s1", approvalHeadID: "head-s1", answer: .allow).perform()
        let reached = await awaitCondition(timeout: 5) { fixture.requests.value.contains { $0["session_id"] == "s1" } }
        XCTAssertTrue(reached)
        _ = try await RespondToApprovalIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s2", approvalHeadID: "head-s2", answer: .allow).perform()
        fixture.releaseHeldRespond()
        _ = try await first

        XCTAssertEqual(fixture.aggregate.rows.map(\.phase), ["waiting_for_approval", "running"])
        XCTAssertNotNil(fixture.aggregate.answerError)
    }

    /// Two answers overlapping while the activity writes are suspended: neither undoes the other's optimistic rows.
    func testOverlappingAnswersKeepBothOptimisticRows() async throws {
        let fixture = try ApprovalAnswerFixture(suspendsWrites: true, in: self)

        async let first = RespondToApprovalIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s1", approvalHeadID: "head-s1", answer: .allow).perform()
        async let second = RespondToApprovalIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s2", approvalHeadID: "head-s2", answer: .allow).perform()
        _ = try await (first, second)

        XCTAssertEqual(fixture.aggregate.rows.map(\.phase), ["running", "running"])
    }

    /// The expanded island has no activity line or header, so a refused answer shows its error above the buttons.
    func testARefusedAnswersErrorShowsInTheExpandedIsland() throws {
        let error = "Unlock Talaria in the app first."
        var run = AgentRunScenario.waiting.state
        run.errorSummary = error
        let island = try hostWindow(AgentRunExpandedIslandBottomView(state: run), size: CGSize(width: 360, height: 100))
        XCTAssertNotNil(HostedAccessibility.element(in: island, label: error))

        var aggregate = TalariaAggregateActivityAttributes.ContentState(
            schemaVersion: 1, activeCount: 1, title: "Talaria", subtitle: "1 needs attention", updatedAt: 0, rows: []
        )
        aggregate.answerError = error
        let rows = try hostWindow(TalariaAggregateRows(state: aggregate, isStale: false, limit: 3, spacing: 5), size: CGSize(width: 360, height: 100))
        XCTAssertNotNil(HostedAccessibility.element(in: rows, label: error))
    }

    /// A 5xx leaves the outcome unknown: the answer stays when the server no longer has that approval pending.
    func testUnknownOutcomeKeepsTheAnswerOnlyWhenTheApprovalIsGone() async throws {
        let stillPending = #"{"pending":{"approval_id":"approval-s1","head_id":"head-s1"}}"#
        for (afterwards, keeps) in [("{}", true), (#"{"pending":{"approval_id":"approval-next","head_id":"head-next"}}"#, true), (stillPending, false)] {
            let fixture = try ApprovalAnswerFixture(
                responses: ["s1": (502, "{}")], pendingBodies: [stillPending, afterwards], in: self
            )

            _ = try await RespondToApprovalIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s1", approvalHeadID: "head-s1", answer: .allow).perform()

            XCTAssertEqual(fixture.requests.value.count, 1, "The answer is never sent twice")
            XCTAssertEqual(fixture.run.status, keeps ? .thinking : .waitingForApproval, afterwards)
        }
    }

    /// ActivityKit reads back the pre-answer state for a moment after an update; the rollback must still land.
    func testRefusalRollsBackWhileTheActivityStillReadsThePreAnswerState() async throws {
        let fixture = try ApprovalAnswerFixture(responses: ["s1": (200, #"{"ok":false}"#)], readsLag: true, in: self)

        _ = try await RespondToApprovalIntent(publisherID: ApprovalAnswerFixture.publisher, sessionID: "s1", approvalHeadID: "head-s1", answer: .allow).perform()

        XCTAssertEqual(fixture.updates.map(\.status), [.thinking, .waitingForApproval])
        XCTAssertNotNil(fixture.run.errorSummary)
        XCTAssertEqual(fixture.aggregate.rows.first?.phase, "waiting_for_approval")
    }
}

/// One waiting run on a relay publisher, as the per-run and aggregate activities show it, beside a second waiting
/// session, and a fixture server. `approval/pending` answers `pendingBodies` in turn (the last repeats), by default
/// the session's own pending approval; `approval/respond` answers `responses` per session, by default success, and
/// holds `heldSession`'s answer until `releaseHeldRespond()`. Without `showsActivities` no Live Activity is on screen. `activeServer` is the server a nil publisher names, as Siri
/// answers for it (TAL-2233).
@MainActor
final class ApprovalAnswerFixture {
    static let publisher = "https://approvals.example.test"
    private(set) var client: APIClient!
    var run: AgentRunActivityAttributes.ContentState
    var aggregate: TalariaAggregateActivityAttributes.ContentState
    private var readRun: AgentRunActivityAttributes.ContentState
    private var readAggregate: TalariaAggregateActivityAttributes.ContentState
    private(set) var updates: [AgentRunActivityAttributes.ContentState] = []
    let requests = LockedTestValue<[[String: String]]>([])
    /// Deny's Undo window (TAL-1488) moves only when the test advances it.
    let clock = ManualTestClock()
    private let held = DispatchSemaphore(value: 0)

    func releaseHeldRespond() { held.signal() }

    /// Waits until Deny's Undo window timer waits on the clock. A Deny first reads the pending approval, so advancing
    /// before then moves time past a deadline the timer has yet to set, and it never fires; an Undo before then
    /// cancels the window before it starts (TAL-2797).
    func awaitDenyWindow(in test: XCTestCase, file: StaticString = #filePath, line: UInt = #line) async {
        let waiting = await test.awaitCondition { self.clock.sleeperCount > 0 }
        XCTAssertTrue(waiting, "The Deny's window never started", file: file, line: line)
    }

    /// Ends Deny's Undo window once its timer waits on the clock.
    func advancePastTheDenyWindow(in test: XCTestCase, file: StaticString = #filePath, line: UInt = #line) async {
        await awaitDenyWindow(in: test, file: file, line: line)
        await clock.advance(by: DeferredDenial.window)
    }

    /// `readsLag` serves each activity's state from before its latest update, as ActivityKit can; `suspendsWrites`
    /// suspends each per-run write, as ActivityKit's `update` does, so another answer can run in between.
    init(
        responses: [String: (status: Int, body: String)] = [:],
        pendingBodies: [String] = [],
        holdsRespondFor heldSession: String? = nil,
        readsLag: Bool = false,
        suspendsWrites: Bool = false,
        activeServer: String? = nil,
        showsActivities: Bool = true,
        in test: XCTestCase
    ) throws {
        run = AgentRunActivityStateReducer.waitingForApproval(
            state: AgentRunActivityStateReducer.initialState(sessionID: "s1", sessionTitle: "Deploy"), approvalHeadID: "head-s1"
        )
        readRun = run
        let row = { (session: String) in
            TalariaAggregateActivityAttributes.ContentState.Row(
                publisherId: Self.publisher, publisherLabel: "approvals", sessionId: session, title: session,
                phase: "waiting_for_approval", status: "Approval", updatedAt: 0, deepLink: "", approvalHeadId: "head-\(session)"
            )
        }
        aggregate = .init(schemaVersion: 1, activeCount: 2, title: "Talaria", subtitle: "2 waiting", updatedAt: 0, rows: [row("s1"), row("s2")])
        readAggregate = aggregate
        let requests = requests
        let pendingQueue = LockedTestValue(pendingBodies)
        let held = held
        let scope = MockURLProtocol.register { request in
            if request.url?.path == "/api/approval/pending" {
                let session = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?
                    .queryItems?.first { $0.name == "session_id" }?.value ?? ""
                let body = pendingQueue.value.first ?? #"{"pending":{"approval_id":"approval-\#(session)","head_id":"head-\#(session)"}}"#
                if pendingQueue.value.count > 1 { pendingQueue.value.removeFirst() }
                return apiTestJSONResponse(body, for: request)
            }
            XCTAssertEqual(request.url?.path, "/api/approval/respond")
            let json = (apiTestBodyData(from: request).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:])
                .compactMapValues { $0 as? String }
            requests.value.append(json)
            if json["session_id"] == heldSession { _ = held.wait(timeout: .now() + 5) }
            let response = responses[json["session_id"] ?? ""] ?? (200, #"{"ok":true,"choice":"once"}"#)
            return apiTestJSONResponse(response.body, statusCode: response.status, for: request)
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MockURLProtocol.self]
        configuration.httpAdditionalHeaders = [MockURLProtocol.scopeHeader: scope]
        let client = APIClient(baseURL: URL(string: Self.publisher)!, session: URLSession(configuration: configuration))
        self.client = client
        let lockName = "ApprovalAnswerFixture.\(UUID())"
        test.addTeardownBlock { UserDefaults().removePersistentDomain(forName: lockName) }
        let original = LiveActivityApprovalResponder.shared
        test.addTeardownBlock { @MainActor in LiveActivityApprovalResponder.shared = original }
        let denialsName = "ApprovalAnswerFixture.denials.\(UUID())"
        test.addTeardownBlock { UserDefaults().removePersistentDomain(forName: denialsName) }
        let originalDenials = DeferredDenial.shared
        test.addTeardownBlock { @MainActor in DeferredDenial.shared = originalDenials }
        DeferredDenial.shared = DeferredDenial(defaults: try XCTUnwrap(UserDefaults(suiteName: denialsName)), clock: clock, effects: .app)
        LiveActivityApprovalResponder.shared = LiveActivityApprovalResponder(
            makeClient: { TalariaRelayClient.originIdentifier($0 ?? activeServer ?? "") == Self.publisher ? client : nil },
            activeServer: { activeServer },
            appLock: AppLockModel(defaults: try XCTUnwrap(UserDefaults(suiteName: lockName))),
            display: .init(
                runs: { [unowned self] in
                    showsActivities ? [.init(id: "run", publisherID: Self.publisher, state: readsLag ? readRun : run)] : []
                },
                updateRun: { [unowned self] in
                    if suspendsWrites { for _ in 0..<5 { await Task.yield() } }
                    XCTAssertEqual($0, "run"); readRun = run; run = $1; updates.append($1)
                },
                aggregates: { [unowned self] in showsActivities ? [.init(id: "all", state: readsLag ? readAggregate : aggregate)] : [] },
                updateAggregate: { [unowned self] in XCTAssertEqual($0, "all"); readAggregate = aggregate; aggregate = $1 }
            )
        )
    }
}
