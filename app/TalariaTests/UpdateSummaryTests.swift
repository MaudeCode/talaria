import SwiftUI
import XCTest
@testable import Talaria
@testable import TalariaKit

/// TAL-759, TAL-2847: Settings › System's Versions rows, the server's summary of a pending update inline, and the
/// update flow they start.
final class UpdateSummaryTests: APIClientTestCase {
    private static let sectionsJSON = """
    {
      "ok": true, "target": "agent", "summary": "", "generated_by": "llm", "source": "release_notes", "cached": false,
      "current_version": "v2026.9.24", "target_version": "v0.21.7",
      "summary_sections": [
        { "title": "What you'll notice", "items": ["Chats open faster."] },
        { "title": "Worth knowing", "items": ["This summary covers v0.21.6 and v0.21.7."] }
      ]
    }
    """

    private static func target(_ json: String) throws -> UpdateTargetInfo {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(UpdateTargetInfo.self, from: Data(json.utf8))
    }

    @MainActor
    func testTheSheetShowsProgressThenOffersRetryAfterAFailure() throws {
        let answered = DispatchSemaphore(value: 0)
        var requests = 0
        let client = makeClient { request in
            requests += 1
            if requests == 1 {
                answered.wait()
                return apiTestJSONResponse(
                    #"{ "error": "model unavailable" }"#, statusCode: 500, for: request
                )
            }
            return apiTestJSONResponse(Self.sectionsJSON, for: request)
        }
        let window = try hostWindow(UpdateSummaryExpansion(target: .agent, client: client, releaseTag: nil))

        let loading = { !HostedAccessibility.elements(in: window, labelContaining: "Summarizing what's new").isEmpty }
        XCTAssertTrue(waitUntil(loading), "Elements: \(HostedAccessibility.labels(in: window))")
        answered.signal()

        XCTAssertTrue(waitUntil { HostedAccessibility.element(in: window, label: "Retry") != nil },
                      "Elements: \(HostedAccessibility.labels(in: window))")
        XCTAssertFalse(HostedAccessibility.elements(in: window, labelContaining: "Couldn't summarize").isEmpty)
        try HostedAccessibility.activate(XCTUnwrap(HostedAccessibility.element(in: window, label: "Retry")))

        XCTAssertTrue(waitUntil { HostedAccessibility.element(in: window, label: "Chats open faster.") != nil },
                      "Elements: \(HostedAccessibility.labels(in: window))")
        XCTAssertFalse(HostedAccessibility.elements(in: window, labelContaining: "Worth knowing").isEmpty)
        // The range shown is the one the server summarized.
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "v2026.9.24 → v0.21.7"))
        XCTAssertEqual(requests, 2)
    }

    /// TAL-2847: an available Web update and a current Agent, each in the shared row with its line and controls.
    @MainActor
    func testVersionsRowsShowAnAvailableUpdateAndAnUpToDateAgent() async throws {
        let check = #"""
        { "checked_at": 1770000000,
          "webui": { "availability": "available", "state": "release_ready", "can_apply": true, "behind": 1, "current_version": "0.0.1",
                     "target_version": "0.0.2", "summary_available": true },
          "agent": { "availability": "up_to_date", "state": "up_to_date", "can_apply": false, "behind": 0, "current_version": "v2026.9.24", "summary_available": false } }
        """#
        try await assertVersionsRows(check: check, summaries: 1, show: ["0.0.1 · 0.0.2 available", "What's new in 0.0.2", "Update to 0.0.2",
                                                                          "v2026.9.24", "Up to date"],
                                     hide: ["Update Hermes Agent", "What's new in Hermes Agent"])
        // Talaria Web's tile is the Talaria mark.
        XCTAssertEqual(UpdateTarget.webui.tile, .asset(AssistantActivitySummary.talariaMarkIcon))
    }

    /// TAL-2847: a behind count stands in for a missing version, and a failed check keeps its wording.
    @MainActor
    func testVersionsRowsShowABehindCountAndAFailedCheck() async throws {
        let check = #"""
        { "webui": { "availability": "available", "state": "commits_behind", "can_apply": true, "behind": 3, "current_version": "0.0.1", "summary_available": false },
          "agent": { "availability": "check_failed", "state": "check_failed", "can_apply": false, "current_version": "v2026.9.24" } }
        """#
        try await assertVersionsRows(check: check, summaries: 0, show: ["0.0.1 · 3 commits behind", "Update Talaria Web",
                                                                          "v2026.9.24 · Couldn't check for updates"],
                                     hide: ["Up to date", "Update Hermes Agent"])
    }

    /// System over `check` shows each of `show` and none of `hide`, with Check as an icon and none of the old status rows,
    /// full-width buttons or release footnotes.
    @MainActor
    private func assertVersionsRows(check: String, summaries: Int, show: [String], hide: [String]) async throws {
        let system = try SystemSettingsFixture(test: self, check: check)
        let (window, _) = try await system.present(size: HostedSize.phone, summaries: summaries)
        defer { system.close(window) }
        for label in show {
            _ = try await requireElement(in: window, label: label)
        }
        for label in hide {
            XCTAssertNil(HostedAccessibility.element(in: window, label: label), label)
        }
        let labels = HostedAccessibility.labels(in: window)
        XCTAssertFalse(labels.contains { ["Status", "Version"].contains($0) }, "\(labels)")
        XCTAssertFalse(labels.contains { $0.contains("Summarize with AI") || $0.contains("Latest release:") }, "\(labels)")
        let checkButton = try XCTUnwrap(HostedAccessibility.element(in: window, identifier: SettingsIndex.systemCheckNow.id))
        XCTAssertEqual(checkButton.accessibilityLabel, "Check for updates")
        XCTAssertLessThanOrEqual(checkButton.accessibilityFrame.width, 60, "Check is an icon, not a full-width button")
        attachHostedScreenshot(window, name: "system-versions-\(show[0])")
    }

    /// TAL-2847: What's new expands the server's summary under its row, in Settings, and collapses it again.
    @MainActor
    func testWhatsNewExpandsTheSummaryInline() async throws {
        let system = try SystemSettingsFixture(test: self)
        let (window, settings) = try await system.present(size: HostedSize.phone)
        defer { system.close(window) }
        let whatsNew = try await requireElement(in: window, label: "What's new in 0.0.2")
        XCTAssertTrue(HostedAccessibility.activate(whatsNew))

        _ = try await requireElement(in: window, label: "Chats open faster.")
        _ = try await requireElement(in: window, label: "v2026.9.24 → v0.21.7")
        XCTAssertNil(settings.presentedViewController, "The summary opens in place, not in a sheet")
        attachHostedScreenshot(window, name: "system-whats-new-expanded")
        try HostedAccessibility.activate(XCTUnwrap(HostedAccessibility.element(in: window, label: "What's new in 0.0.2")))
        let collapsed = await awaitCondition { HostedAccessibility.element(in: window, label: "Chats open faster.") == nil }
        XCTAssertTrue(collapsed, "What's new collapses the summary")
        XCTAssertEqual(system.checks.value, 1, "Opening System checks for updates once, not once per row")
    }

    /// TAL-2847, TAL-2842: Update starts the install at once and the Updating sheet follows it.
    @MainActor
    func testUpdateIconOpensTheUpdatingSheet() async throws {
        let sample = try UpdatingFixture()
        let inbox = try sample.envelope(sample.progress("installing"), asTabUpdate: true)
        let applies = LockedTestValue(0)
        let system = try SystemSettingsFixture(test: self, notifications: inbox) { _ in applies.value += 1 }
        let (window, _) = try await system.present(size: HostedSize.phone)
        defer { system.close(window) }

        let update = try await requireElement(in: window, label: "Update to 0.0.2")
        XCTAssertTrue(HostedAccessibility.activate(update))
        let step = try await requireElement(in: window, "The Updating sheet follows the update") {
            HostedAccessibility.identifier(of: $0) == "updating-step-download"
        }
        XCTAssertEqual(step.accessibilityValue, "Running")
        XCTAssertEqual(applies.value, 1)
        attachHostedScreenshot(window, name: "system-update-opens-updating")
    }

    @MainActor
    func testSystemOffersAgentUpdateWhenTheServerCanApplyIt() async throws {
        let system = try SystemSettingsFixture(test: self)
        let (window, _) = try await system.present(size: HostedSize.phone)
        defer { system.close(window) }

        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Update to v0.21.7"))
        // Without a server agent_compatible_ref there is no install-by-version button (TAL-2836).
        XCTAssertFalse(HostedAccessibility.elements(in: window).contains { $0.accessibilityLabel?.hasPrefix("Install ") == true })
        attachHostedScreenshot(window, name: "agent-update-settings")
    }

    /// TAL-1135, TAL-2847: What's new names the newest release first when it is not the one the update installs.
    @MainActor
    func testWhatsNewNamesADistinctLatestReleaseOnly() async throws {
        var check = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("updates-check")) as? [String: Any])
        var web = try XCTUnwrap(check["webui"] as? [String: Any])
        let tag = try XCTUnwrap(web["latest_release_tag"] as? String)
        web["latest_release_tag_distinct"] = true
        check["webui"] = web
        var agent = try XCTUnwrap(check["agent"] as? [String: Any])
        agent["latest_release_tag_distinct"] = nil
        check["agent"] = agent
        let system = try SystemSettingsFixture(test: self, check: String(decoding: JSONSerialization.data(withJSONObject: check), as: UTF8.self))
        let (window, _) = try await system.present(size: HostedSize.phone)
        defer { system.close(window) }
        for index in 0..<2 {
            let buttons = HostedAccessibility.elements(in: window, labelContaining: "What's new in ")
            XCTAssertTrue(HostedAccessibility.activate(try XCTUnwrap(buttons.dropFirst(index).first)))
        }

        _ = try await requireElement(in: window, label: "v2026.9.24 → v0.21.7 · \(tag)")
        _ = try await requireElement(in: window, label: "v2026.9.24 → v0.21.7")
        attachHostedScreenshot(window, name: "latest-release-tags-phone")
    }

    @MainActor
    func testSystemPresentsDashboardConsentAfterTheRevisionAlert() async throws {
        let refreshWire = try sharedContractFixture("agent-update-refresh")
        let offered = try XCTUnwrap(JSONSerialization.jsonObject(with: refreshWire) as? [String: Any])
        let revision = try XCTUnwrap(offered["candidate_revision"] as? String)
        let revisionOffer = #"{"ok":false,"confirmation_required":true,"candidate_revision":"\#(revision)","message":"Confirm this revision."}"#
        let system = try SystemSettingsFixture(test: self) { request in
            let body = apiTestBodyData(from: request.request).flatMap {
                try? JSONSerialization.jsonObject(with: $0) as? [String: String]
            }
            let reply = body?["confirmed_agent_revision"] == revision ? String(decoding: refreshWire, as: UTF8.self) : revisionOffer
            request.complete(withJSON: reply)
        }
        let (window, settings) = try await system.present(size: HostedSize.phone)
        defer { system.close(window) }
        func alert(_ title: String) async throws -> UIAlertController {
            _ = await awaitCondition { (settings.presentedViewController as? UIAlertController)?.title == title }
            let result = try XCTUnwrap(settings.presentedViewController as? UIAlertController, "Missing \(title)")
            XCTAssertEqual(result.title, title)
            return result
        }
        let update = try await requireElement(in: window, label: "Update to v0.21.7")
        XCTAssertTrue(HostedAccessibility.activate(update))
        let install = try await alert("Install Hermes Agent update?")
        XCTAssertTrue(HostedAccessibility.tap("Install", in: install))

        let refresh = try await alert("Refresh dashboards and update?")
        let details = try XCTUnwrap(offered["refresh_confirmation"] as? [String: Any])
        let service = try XCTUnwrap((details["services"] as? [String])?.first)
        XCTAssertTrue(refresh.message?.contains(service) == true)
        XCTAssertTrue(refresh.message?.contains(revision) == true)
    }

    @MainActor
    func testUpdatingShowsTheServerStepsAndLocksTheActiveSheet() async throws {
        let sample = try UpdatingFixture()
        let recovering = try sample.record(phase: "recovering")
        let (window, _) = try await hostUpdating(recovering, tracking: false)
        for step in try XCTUnwrap(recovering["steps"] as? [[String: Any]]) {
            _ = try await requireElement(in: window, label: XCTUnwrap(step["label"] as? String))
        }
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Close"))
        let sheet = try XCTUnwrap(window.rootViewController?.presentedViewController)
        let presentation = try XCTUnwrap(sheet.presentationController)
        XCTAssertTrue(sheet.isModalInPresentation || presentation.delegate?.presentationControllerShouldDismiss?(presentation) == false)
        attachHostedScreenshot(window, name: "updating-active")
    }

    /// TAL-2842: the server holds the apply request open for the whole install, so the sheet follows the tab's record
    /// from the next poll instead of waiting for the request to return.
    @MainActor
    func testTappingUpdateOpensTheSheetBeforeTheApplyRequestReturns() async throws {
        let sample = try UpdatingFixture()
        let installing = try sample.progress("installing")
        let inbox = try sample.envelope(installing, asTabUpdate: true)
        let apply = DeferredRequests()
        let client = deferredClient { request in
            switch request.request.url?.path {
            case "/api/updates/apply": _ = apply.append(request)
            case "/api/update-notifications": request.complete(withJSON: inbox)
            default:
                XCTFail("Unexpected request: \(request.request)")
                request.complete(withJSON: "{}", statusCode: 404)
            }
        }
        let updates = UpdateNotificationCenterViewModel(server: client.baseURL, client: client)
        let model = ServerUpdateModel(client: client)
        let window = try hostWindow(Color.clear.updatingPresentation(updates, onAPIError: { XCTFail("\($0)") }))
        let updating = Task { await model.apply(notifications: updates) }
        defer { updating.cancel() }
        try await pollUntil { apply.count == 1 }

        await updates.refresh()
        let step = try await requireElement(in: window, "The sheet shows the active step while the apply request is open") {
            HostedAccessibility.identifier(of: $0) == "updating-step-download"
        }
        XCTAssertEqual(step.accessibilityValue, "Running")
        XCTAssertFalse(apply.request(at: 0).isStopped, "The apply request is still open")
        XCTAssertNotNil(window.rootViewController?.presentedViewController)
    }

    /// TAL-2841: the active step's detail, measured progress and output tail; done steps keep their durations.
    @MainActor
    func testTheActiveStepShowsItsDetailProgressAndOutput() async throws {
        let sample = try UpdatingFixture()
        var restarting = try sample.progress("restarting")
        var steps = try XCTUnwrap(restarting["steps"] as? [[String: Any]])
        let active = try XCTUnwrap(steps.firstIndex { $0["state"] as? String == "active" })
        steps[active]["detail"] = "Waiting for 1 chat to finish"
        steps[active]["progress"] = ["done": 30, "total": 120, "unit": "objects"]
        restarting["steps"] = steps
        let (window, _) = try await hostUpdating(restarting)

        _ = try await requireElement(in: window, label: "Waiting for 1 chat to finish")
        let progress = try XCTUnwrap(HostedAccessibility.element(in: window, identifier: "updating-progress"))
        XCTAssertEqual(progress.accessibilityLabel, "25%")
        // Downloaded ran 10:00:00 to 10:00:20 in the fixture.
        _ = try await requireElement(in: window, label: "20s")
        for wait in try XCTUnwrap(restarting["restart_waiting_for"] as? [[String: Any]]) {
            _ = try await requireElement(in: window, label: XCTUnwrap(wait["label"] as? String))
        }
        let lines = try XCTUnwrap(restarting["output_tail"] as? [String])
        XCTAssertNil(HostedAccessibility.element(in: window, label: lines.joined(separator: "\n")), "The output starts collapsed")
        let output = try await requireElement(in: window, label: "Output")
        XCTAssertTrue(HostedAccessibility.activate(output))
        _ = try await requireElement(in: window, label: lines.joined(separator: "\n"))
        attachHostedScreenshot(window, name: "updating-restarting")
    }

    /// TAL-2840: the owner's recovery failure, four services each repeated three times in `detail`, reads as one
    /// summary line and one row per service.
    @MainActor
    func testAStoppedRecoveryListsEachServiceOnceUnderItsSummary() async throws {
        let sample = try UpdatingFixture()
        var failed = try sample.record(phase: "recovering")
        let reasons = (1...4).map { ["subject": "ai.hermes.gateway-\($0)", "reason": "configuration changed"] }
        let wall = Array(repeating: reasons.map { "\($0["subject"]!) remains owed: configuration changed." }, count: 3)
            .flatMap { $0 }.joined(separator: "\n")
        failed.merge(["phase": "failed", "active": false, "presents_dialog": false, "dialog_close": "close", "detail": wall,
                      "failure_summary": "4 gateway services: configuration changed", "failure_reasons": reasons,
                      "steps": [["id": "recovery", "label": "Recovering", "state": "failed"]]]) { $1 }
        let (window, _) = try await hostUpdating(failed)

        _ = try await requireElement(in: window, label: "4 gateway services: configuration changed")
        let rows = HostedAccessibility.elements(in: window).filter { HostedAccessibility.identifier(of: $0) == "updating-failure-reason" }
        XCTAssertEqual(rows.compactMap(\.accessibilityLabel), reasons.map { "\($0["subject"]!), configuration changed" })
        XCTAssertTrue(HostedAccessibility.elements(in: window, labelContaining: "remains owed").isEmpty, "The raw detail stays out of the sheet")
        attachHostedScreenshot(window, name: "updating-recovery-failed")
    }

    @MainActor
    func testUpdatingWaitShowsEachBlockerAndRestartNowPerformsTheServerAction() async throws {
        let sample = try UpdatingFixture()
        var waiting = try sample.progress("waiting")
        // The wait has no `finished_at`, so its clock keeps running although the record is not `active`.
        waiting["started_at"] = Date(timeIntervalSinceNow: -3_700).formatted(.iso8601)
        let recordID = try XCTUnwrap(waiting["id"] as? String)
        let action = try XCTUnwrap((waiting["actions"] as? [[String: Any]])?.first)
        let actionID = try XCTUnwrap(action["id"] as? String)
        let performed = LockedTestValue<[String]>([])
        let (window, updates) = try await hostUpdating(waiting, performed: performed)
        _ = try await requireElement(in: window, "The waiting update's elapsed time counts to now") {
            $0.accessibilityLabel?.hasSuffix(" · 1:01:40") == true || $0.accessibilityLabel?.hasSuffix(" · 1:01:41") == true
        }
        let chips = HostedAccessibility.elements(in: window).filter { HostedAccessibility.identifier(of: $0) == "updating-restart-wait" }
        let waits = try XCTUnwrap(waiting["restart_waiting_for"] as? [[String: Any]])
        XCTAssertEqual(chips.compactMap(\.accessibilityLabel), waits.compactMap { $0["label"] as? String })
        _ = try await requireElement(in: window, label: "Restart later")
        attachHostedScreenshot(window, name: "updating-gateway-wait")

        let record = try XCTUnwrap(updates.updating)
        let restartAction = try XCTUnwrap(record.actions.first { $0.id == actionID })
        let restart = try await requireElement(in: window, label: "Restart now")
        XCTAssertTrue(restart.accessibilityTraits.contains(.button))
        XCTAssertTrue(HostedAccessibility.activate(restart))
        // The action rereads the inbox after its write; wait until it finishes, so that read never outlives this test.
        try await pollUntil { performed.value == [actionID] && !updates.isPerforming(restartAction, for: record) }
        XCTAssertEqual(performed.value, [actionID])
        XCTAssertNil(updates.lastError)
        XCTAssertEqual(updates.updating?.id, recordID)
    }

    @MainActor
    func testUpdatingRestartLaterLeavesTheNoticeInTheInbox() async throws {
        let sample = try UpdatingFixture()
        let waiting = try sample.record(phase: "waiting_for_idle")
        let recordID = try XCTUnwrap(waiting["id"] as? String)
        let (window, updates) = try await hostUpdating(waiting)
        let later = try await requireElement(in: window, label: "Restart later")
        XCTAssertTrue(HostedAccessibility.activate(later))
        let dismissed = await awaitCondition { window.rootViewController?.presentedViewController == nil }
        XCTAssertTrue(dismissed)
        XCTAssertEqual(updates.notifications.first?.id, recordID, "Deferring leaves the server notice in the inbox")
    }

    @MainActor
    func testUpdatingRingUsesTheServerWaitingFlag() async throws {
        let sample = try UpdatingFixture()
        var installing = try sample.progress("installing")
        installing["waiting_for_restart"] = true
        let activeStep = try XCTUnwrap((installing["steps"] as? [[String: Any]])?.first { $0["state"] as? String == "active" })
        let activeID = try XCTUnwrap(activeStep["id"] as? String)
        let (window, _) = try await hostUpdating(installing)
        let row = try XCTUnwrap(HostedAccessibility.element(in: window, identifier: "updating-step-\(activeID)"))
        XCTAssertEqual(row.accessibilityValue, "Waiting")
    }

    /// While the restarting server answers no poll, the active step says so with the attempt count.
    @MainActor
    func testFailedPollsDuringAnUpdateShowServerOfflineReconnecting() async throws {
        let sample = try UpdatingFixture()
        let installing = try sample.progress("installing")
        let inbox = try sample.envelope(installing)
        let offline = LockedTestValue(false)
        let client = deferredClient { request in
            guard request.request.url?.path == "/api/update-notifications" else {
                XCTFail("Unexpected request: \(request.request)")
                return request.complete(withJSON: "{}", statusCode: 404)
            }
            if offline.value { request.fail(with: URLError(.cannotConnectToHost)) } else { request.complete(withJSON: inbox) }
        }
        let updates = UpdateNotificationCenterViewModel(server: client.baseURL, client: client)
        let window = try hostWindow(Color.clear.updatingPresentation(updates, onAPIError: { XCTFail("\($0)") }))
        let tab = updates.beginUpdate()
        await updates.followUpdate(tabID: tab, notificationID: installing["id"] as? String)
        _ = try await requireElement(in: window, label: XCTUnwrap(installing["title"] as? String))

        offline.value = true
        await updates.refresh()
        await updates.refresh()
        _ = try await requireElement(in: window, label: "Server offline, reconnecting · try 2")
        XCTAssertNotNil(HostedAccessibility.element(in: window, identifier: "updating-step-download"), "The timeline stays up")
    }

    @MainActor
    func testUpdatingShowsTheFailureDetailAndClosesOnRequest() async throws {
        let sample = try UpdatingFixture()
        let failed = try sample.progress("failed")
        let (window, _) = try await hostUpdating(failed)
        _ = try await requireElement(in: window, label: XCTUnwrap(failed["detail"] as? String))
        let close = try await requireElement(in: window, label: "Close")
        attachHostedScreenshot(window, name: "updating-failed")

        XCTAssertTrue(HostedAccessibility.activate(close))
        let dismissed = await awaitCondition { window.rootViewController?.presentedViewController == nil }
        XCTAssertTrue(dismissed)
    }

    @MainActor
    func testUpdatingShowsTheNewVersionAndDurationBeforeDismissingItself() async throws {
        let sample = try UpdatingFixture()
        let finished = try sample.progress("succeeded")
        let id = try XCTUnwrap(finished["id"] as? String)
        let (window, updates) = try await hostUpdating(finished)
        let done = try XCTUnwrap(HostedAccessibility.element(in: window, identifier: "updating-done"))
        // The fixture's update ran 10:00:00 to 10:01:10.
        XCTAssertEqual(done.accessibilityLabel, "Talaria Web 1.25.3, Updated in 1m 10s")
        attachHostedScreenshot(window, name: "updating-success")

        let dismissed = await awaitCondition { updates.completedUpdateID == id && window.rootViewController?.presentedViewController == nil }
        XCTAssertTrue(dismissed)
    }

    /// A success without `to_version`, from a retained server, still names the version its last step verified.
    @MainActor
    func testASuccessWithoutAToVersionShowsTheVerifiedStep() async throws {
        let finished = try UpdatingFixture().record(phase: "succeeded")
        XCTAssertNil(finished["to_version"])
        let verified = try XCTUnwrap((finished["steps"] as? [[String: Any]])?.last?["label"] as? String)
        let (window, _) = try await hostUpdating(finished)
        let done = try XCTUnwrap(HostedAccessibility.element(in: window, identifier: "updating-done"))
        XCTAssertEqual(done.accessibilityLabel, verified)
    }

    /// A poll can show the record waiting for confirmation before the apply request returns; the confirmation it
    /// returns then closes the Updating sheet, so the Settings alert is not covered.
    @MainActor
    func testAConfirmationSeenBeforeTheApplyRequestReturnsClosesTheSheet() async throws {
        let sample = try UpdatingFixture()
        var confirming = try sample.progress("installing")
        confirming.merge(["phase": "awaiting_confirmation", "active": false, "presents_dialog": false, "dialog_close": "close"]) { $1 }
        let inbox = try sample.envelope(confirming, asTabUpdate: true)
        let apply = DeferredRequests()
        let client = deferredClient { request in
            switch request.request.url?.path {
            case "/api/updates/apply": _ = apply.append(request)
            case "/api/update-notifications": request.complete(withJSON: inbox)
            default:
                XCTFail("Unexpected request: \(request.request)")
                request.complete(withJSON: "{}", statusCode: 404)
            }
        }
        let updates = UpdateNotificationCenterViewModel(server: client.baseURL, client: client)
        let model = ServerUpdateModel(client: client)
        let updating = Task { await model.apply(notifications: updates) }
        defer { updating.cancel() }
        try await pollUntil { apply.count == 1 }
        await updates.refresh()
        XCTAssertEqual(updates.updating?.phase, "awaiting_confirmation")

        apply.request(at: 0).complete(withJSON: #"{"ok":false,"confirmation_required":true,"candidate_revision":"abc1234","message":"Confirm this revision."}"#)
        await updating.value
        XCTAssertNil(updates.updating, "The confirmation the request returned closes the sheet")
    }

    @MainActor
    func testScheduledCompletionNotificationOpensItsDestinationWithoutReadingIt() async throws {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("cron-completion-notifications")) as? [String: Any])
        let destination = try XCTUnwrap(fixture["destination"] as? [String: String])
        let label = try XCTUnwrap(destination["label"])
        let sample = try UpdatingFixture()
        var record = try sample.record(phase: "succeeded")
        record["kind"] = "cron_completion"
        record["destination"] = destination
        record["unread"] = true
        let inbox = try sample.envelope(record)
        let client = makeClient { request in
            guard request.httpMethod == "GET", request.url?.path == "/api/update-notifications" else {
                XCTFail("Opening a scheduled completion must leave it unread: \(request)")
                return apiTestJSONResponse("{}", statusCode: 404, for: request)
            }
            let query = request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems }
            XCTAssertEqual(query?.first { $0.name == "cron_completions" }?.value, "1")
            return apiTestJSONResponse(inbox, for: request)
        }
        let updates = UpdateNotificationCenterViewModel(server: client.baseURL, client: client)
        var opened: UpdateNotificationDestination?
        let window = try hostWindow(UpdateNotificationsSheet(
            viewModel: updates, onAPIError: { XCTFail("\($0)") }, openDestination: { opened = $0 }
        ))
        let action = try await requireElement(in: window, label: label)
        XCTAssertTrue(HostedAccessibility.activate(action))
        XCTAssertEqual(opened, updates.notifications.first?.destination)
        XCTAssertEqual(opened?.key, "tasks.history")
    }

    @MainActor
    func testNotificationsShowsMultilineFailureDetailBelowItsMessage() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.updateNotificationsArgument], for: self)
        let message = "The synthetic update could not be installed."
        let detail = "The build could not resolve a required package.\nCheck the build log before retrying the update."
        let variants = keepsHostedScreenshots ? HostedVariant.gallery : Array(HostedVariant.gallery.prefix(1))
        try await renderHostedPage("update-notifications", variants: variants) {
            let updates = UpdateNotificationCenterViewModel(server: fixture.client.baseURL, client: fixture.client)
            UpdateNotificationsSheet(viewModel: updates, onAPIError: { XCTFail("\($0)") }, openDestination: { _ in })
        } inspect: { window, variant in
            _ = try await requireElement(in: window, label: message)
            let labels = HostedAccessibility.labels(in: window)
            let messageIndex = try XCTUnwrap(labels.firstIndex(of: message))
            let detailIndex = try XCTUnwrap(labels.firstIndex(of: detail),
                                           "The failed update's multiline server detail should be visible. Labels: \(labels)")
            XCTAssertEqual(detailIndex, messageIndex + 1)
            if variant.name == "phone-light" {
                XCTAssertEqual(labels.filter { $0 == "Talaria Web update" }.count, 2,
                               "The null-detail row has only its title and message before the timestamp")
            }
        }
    }

    /// Presents the Updating sheet over a window, following `record` as the update this tab started.
    @MainActor
    private func hostUpdating(
        _ record: [String: Any], tracking: Bool = true, performed: LockedTestValue<[String]>? = nil
    ) async throws -> (UIWindow, UpdateNotificationCenterViewModel) {
        let updates = try await updatingCenter(showing: record, tracking: tracking, performed: performed)
        let window = try hostWindow(Color.clear.updatingPresentation(updates, onAPIError: { XCTFail("\($0)") }))
        _ = try await requireElement(in: window, label: XCTUnwrap(record["title"] as? String))
        return (window, updates)
    }

    /// TAL-2248: Check presents its alert over Settings, once, and dismissing it leaves Settings open.
    @MainActor
    func testSystemAlertsPresentOverSettingsOnce() async throws {
        let system = try SystemSettingsFixture(test: self)
        for size in [HostedSize.phone, HostedSize.duoInner] {
            let (window, settings) = try await system.present(size: size)
            let button = try await requireElement(in: window, label: SettingsIndex.systemCheckNow.title)
            XCTAssertTrue(HostedAccessibility.activate(button))
            _ = await awaitCondition { settings.presentedViewController is UIAlertController }
            let alert = try XCTUnwrap(settings.presentedViewController as? UIAlertController, "Check's alert presents over Settings")
            XCTAssertTrue(HostedAccessibility.tap("Dismiss", in: alert))
            let dismissed = await awaitCondition { settings.presentedViewController == nil && alert.presentingViewController == nil }
            XCTAssertTrue(dismissed, "Check's alert presents once")
            XCTAssertTrue(window.rootViewController?.presentedViewController === settings, "Check's alert leaves Settings open")
            XCTAssertFalse(settings.isBeingDismissed, "Check's alert closes Settings")
            system.close(window)
        }
    }

    @MainActor
    func testSystemLabelsAWebUpdateThatDropsTheAgentAndInstallsTheCompatibleVersion() async throws {
        let bodies = LockedTestValue<[[String: String]]>([])
        let system = try SystemSettingsFixture(test: self, check: agentBoundaryCheck) { request in
            bodies.value.append(apiTestBodyData(from: request.request).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: String] } ?? [:])
            request.complete(withJSON: #"{"ok":false,"message":"Synthetic refusal"}"#)
        }
        let (window, _) = try await system.present(size: HostedSize.phone)
        defer { system.close(window) }
        _ = try await requireElement(in: window, label: "0.0.1 · web-v1.19.0 available")
        _ = try await requireElement(in: window, label: "Needs Agent v0.23.4–v0.23.6")
        attachHostedScreenshot(window, name: "web-agent-boundary")
        let install = try await requireElement(in: window, label: "Install 1.18.0")
        XCTAssertTrue(HostedAccessibility.activate(install))
        _ = await awaitCondition { !bodies.value.isEmpty }

        XCTAssertEqual(bodies.value.map { $0["version"] }, ["1.18.0"])
    }

    @MainActor
    func testSystemConfirmsAWebUpdateThatDropsTheAgentWithTheServerMessage() async throws {
        let message = "Talaria Web 1.19.0 needs Hermes Agent v0.23.4–v0.23.6, and this server runs Hermes Agent v0.23.1."
        let offer = #"{"ok":false,"confirmation_required":true,"message":"\#(message)","agent_support_confirmation":{"version":"1.19.0","installed_agent_version":"0.23.1","supported_range":"v0.23.4–v0.23.6","message":"\#(message)"}}"#
        let bodies = LockedTestValue<[[String: String]]>([])
        let system = try SystemSettingsFixture(test: self, check: agentBoundaryCheck) { request in
            bodies.value.append(apiTestBodyData(from: request.request).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: String] } ?? [:])
            request.complete(withJSON: bodies.value.count == 1 ? offer : #"{"ok":false,"message":"Synthetic refusal"}"#)
        }
        let (window, settings) = try await system.present(size: HostedSize.phone)
        defer { system.close(window) }
        let update = try await requireElement(in: window, label: "Update to web-v1.19.0")
        XCTAssertTrue(HostedAccessibility.activate(update))
        _ = await awaitCondition { (settings.presentedViewController as? UIAlertController)?.title == "Install Talaria Web update?" }
        let consent = try XCTUnwrap(settings.presentedViewController as? UIAlertController)
        XCTAssertEqual(consent.message, message)
        attachHostedScreenshot(window, name: "web-agent-boundary-consent")
        XCTAssertTrue(HostedAccessibility.tap("Update anyway", in: consent))
        _ = await awaitCondition { bodies.value.count == 2 }

        XCTAssertEqual(bodies.value.map { $0["confirmed_web_version"] }, [nil, "1.19.0"])
    }

    private var agentBoundaryCheck: String {
        get throws { String(decoding: try sharedContractFixture("web-update-agent-boundary"), as: UTF8.self) }
    }

    @MainActor
    func testSystemOffersUpdateAnywayAndRequiresConsent() async throws {
        let responses = try XCTUnwrap(
            JSONSerialization.jsonObject(with: sharedContractFixture("web-update-interrupt")) as? [String: [String: Any]]
        )
        let offer = try XCTUnwrap(responses["offered"])
        let confirmation = try XCTUnwrap(offer["interrupt_confirmation"] as? [String: Any])
        let token = try XCTUnwrap(confirmation["token"] as? String)
        let count = try XCTUnwrap(confirmation["runs"] as? Int)
        let offered = String(decoding: try JSONSerialization.data(withJSONObject: offer), as: UTF8.self)
        let refusal = try XCTUnwrap(responses["not_offered"])
        let refused = String(decoding: try JSONSerialization.data(withJSONObject: refusal), as: UTF8.self)
        let tokens = LockedTestValue<[String]>([])
        let system = try SystemSettingsFixture(test: self) { request in
            let body = apiTestBodyData(from: request.request).flatMap {
                try? JSONSerialization.jsonObject(with: $0) as? [String: String]
            }
            tokens.value.append(body?["interrupt_token"] ?? "")
            request.complete(withJSON: tokens.value.count == 1 ? offered : refused)
        }
        let (window, settings) = try await system.present(size: HostedSize.phone)
        defer { system.close(window) }
        let update = try await requireElement(in: window, label: "Update to 0.0.2")
        attachHostedScreenshot(window, name: "web-update-before")
        XCTAssertTrue(HostedAccessibility.activate(update))

        let action = try await requireElement(in: window, label: "Update anyway")
        let message = try XCTUnwrap(offer["message"] as? String)
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: message), "The row names the refusal")
        attachHostedScreenshot(window, name: "web-update-offered")
        XCTAssertTrue(HostedAccessibility.activate(action))
        let presented = await presentedAlert(in: window)
        let alert = try XCTUnwrap(presented)
        XCTAssertTrue(alert.message?.contains("\(count) running chats") == true)
        attachHostedScreenshot(window, name: "web-update-consent")
        XCTAssertTrue(HostedAccessibility.tap("Cancel", in: alert))
        let dismissed = await awaitCondition { settings.presentedViewController == nil }
        XCTAssertTrue(dismissed)
        XCTAssertEqual(tokens.value, [""])

        let retry = try await requireElement(in: window, label: "Update anyway")
        XCTAssertTrue(HostedAccessibility.activate(retry))
        let confirmed = await presentedAlert(in: window)
        XCTAssertTrue(HostedAccessibility.tap("Update anyway", in: try XCTUnwrap(confirmed)))
        let refusedMessage = try XCTUnwrap(refusal["message"] as? String)
        let settled = await awaitCondition { HostedAccessibility.element(in: window, label: refusedMessage) != nil }
        XCTAssertTrue(settled)
        XCTAssertEqual(tokens.value, ["", token])
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Update anyway"))
        attachHostedScreenshot(window, name: "web-update-refused")
    }

    /// Settings > System on a fresh window against a server whose both targets offer a summarized update.
    @MainActor
    private struct SystemSettingsFixture {
        let checks = LockedTestValue(0)
        private let fixture: FixtureApp
        private let server: URL
        private unowned let test: UpdateSummaryTests

        init(test: UpdateSummaryTests, check: String = Self.defaultCheck, notifications: String? = nil,
             apply: ((DeferredMockURLProtocol) -> Void)? = nil) throws {
            self.test = test
            fixture = try FixtureApp(for: test)
            let host = "system-summary-\(UUID().uuidString.lowercased()).test"
            server = try XCTUnwrap(URL(string: "https://\(host)"))
            let checks = checks
            DeferredMockURLProtocol.setOnRequest({ request in
                switch (request.request.httpMethod, request.request.url?.path) {
                case ("GET", "/api/updates/check"):
                    checks.value += 1
                    request.complete(withJSON: check)
                case (_, "/api/updates/check"): request.complete(withJSON: check)
                case (_, "/api/updates/summary"): request.complete(withJSON: UpdateSummaryTests.sectionsJSON)
                case (_, "/api/settings"): request.complete(withJSON: #"{ "webui_version": "0.0.1" }"#)
                case ("POST", "/api/updates/apply") where apply != nil: apply?(request)
                case (_, "/api/update-notifications") where notifications != nil: request.complete(withJSON: notifications ?? "")
                default: request.complete(withJSON: "{}")
                }
            }, forHost: host)
            let previousHook = UITestURLSessionHook.configure
            UITestURLSessionHook.configure = { $0.protocolClasses = [DeferredMockURLProtocol.self] }
            test.addTeardownBlock {
                UITestURLSessionHook.configure = previousHook
                DeferredMockURLProtocol.setOnRequest(nil, forHost: host)
            }
        }

        private static let defaultCheck = #"""
        { "webui": { "state": "release_ready", "can_apply": true, "behind": 1, "current_version": "0.0.1",
                     "target_version": "0.0.2", "summary_available": true },
          "agent": { "state": "release_ready", "can_apply": true, "behind": 1, "current_version": "v2026.9.24",
                     "target_version": "v0.21.7", "summary_available": true } }
        """#

        /// Hosts Settings > System in its sheet and waits until `summaries` rows offer What's new.
        func present(size: CGSize, summaries: Int = 2) async throws -> (UIWindow, UIViewController) {
            checks.value = 0
            let window = try test.hostWindow(Color.clear.sheet(isPresented: .constant(true)) {
                NavigationStack {
                    SettingsPaneView(authManager: fixture.environment.authManager, server: server, pane: .category(.system))
                }
            }, size: size)
            let presented = await test.presentedController(in: window)
            let settings = try XCTUnwrap(presented, "Settings presents")
            let offered = await test.awaitCondition {
                checks.value > 0 && HostedAccessibility.elements(in: window, labelContaining: "What's new in ").count == summaries
                    && HostedAccessibility.element(in: window, label: "Talaria Web") != nil
            }
            XCTAssertTrue(offered, "Elements: \(HostedAccessibility.labels(in: window))")
            return (window, settings)
        }

        func close(_ window: UIWindow) {
            window.isHidden = true
            window.rootViewController = nil
        }
    }

    func testTheSummaryFormatsAKnownRange() {
        XCTAssertEqual(versionRange("v2026.9.24", "v0.21.7"), "v2026.9.24 → v0.21.7")
        XCTAssertNil(versionRange("v2026.9.24", nil))
    }

    func testTheVersionLineWordsEveryServerState() throws {
        let line = { (json: String) in try ComponentUpdateLine(version: "0.0.1", info: Self.target(json)).text }
        XCTAssertEqual(try line(#"{ "state": "release_ready", "can_apply": true, "target_version": "v0.21.7" }"#), "0.0.1 · v0.21.7 available")
        XCTAssertEqual(try line(#"{ "state": "finish", "can_apply": true, "behind": 0 }"#), "0.0.1 · Update available")
        // Only an update the server can apply is available; the rest wait on the server, as Check words them.
        XCTAssertEqual(try line(#"{ "state": "release_ready", "can_apply": false, "target_version": "v0.21.7" }"#),
                       "0.0.1 · Update on the server")
        XCTAssertEqual(try line(#"{ "state": "manual" }"#), "0.0.1 · Update on the server")
        XCTAssertEqual(try line(#"{ "state": "off", "behind": 0 }"#), "0.0.1 · Update checks are off")
        XCTAssertTrue(try ComponentUpdateLine(version: "0.0.1", info: Self.target(#"{ "state": "up_to_date" }"#)).isUpToDate)
        XCTAssertEqual(try line(#"{ "behind": null }"#), "0.0.1")
    }

    func testTheVersionLineUsesAvailabilityBeforeLegacyState() throws {
        let info = try Self.target(#"{ "availability": "check_failed", "state": "up_to_date" }"#)
        let line = ComponentUpdateLine(version: "0.0.1", info: info)
        XCTAssertEqual(line.text, "0.0.1 · Couldn't check for updates")
        XCTAssertFalse(line.isUpToDate)
    }
}

/// The shared update fixtures: `update-notifications` (TAL-1138, TAL-2840) and `update-progress` (TAL-2841).
struct UpdatingFixture {
    let response: [String: Any]
    private let progressStates: [String: [String: Any]]

    init() throws {
        response = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("update-notifications")) as? [String: Any])
        progressStates = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("update-progress")) as? [String: [String: Any]])
    }

    func record(phase: String) throws -> [String: Any] {
        let rows = try XCTUnwrap(response["notifications"] as? [[String: Any]])
        return try XCTUnwrap(rows.first { $0["phase"] as? String == phase })
    }

    /// One `update-progress` record: `installing`, `waiting`, `restarting`, `succeeded` or `failed`.
    func progress(_ state: String) throws -> [String: Any] {
        try XCTUnwrap(progressStates[state], state)
    }

    func envelope(_ record: [String: Any], asTabUpdate: Bool = false) throws -> String {
        var copy = response
        copy["notifications"] = asTabUpdate ? [] : [record]
        copy["tab_update"] = asTabUpdate ? record : NSNull()
        return String(decoding: try JSONSerialization.data(withJSONObject: copy), as: UTF8.self)
    }
}

extension XCTestCase {
    /// An update center showing `record` in its Updating sheet, from a fake server that only lists it and, given
    /// `performed`, records each action performed on it. `tracking` follows it as this tab's update; otherwise the
    /// record presents itself (`presents_dialog`).
    @MainActor
    func updatingCenter(
        showing record: [String: Any], tracking: Bool = true, performed: LockedTestValue<[String]>? = nil
    ) async throws -> UpdateNotificationCenterViewModel {
        let sample = try UpdatingFixture()
        let inbox = try sample.envelope(record)
        let id = try XCTUnwrap(record["id"] as? String)
        let recordJSON = String(decoding: try JSONSerialization.data(withJSONObject: record), as: UTF8.self)
        let host = "updating-\(UUID().uuidString.lowercased()).test"
        DeferredMockURLProtocol.setOnRequest({ request in
            let path = request.request.url?.path ?? ""
            if request.request.httpMethod == "GET", path == "/api/update-notifications" {
                request.complete(withJSON: inbox)
            } else if let performed, request.request.httpMethod == "POST", path.hasPrefix("/api/update-notifications/\(id)/actions/") {
                performed.value.append(String(path.dropFirst("/api/update-notifications/\(id)/actions/".count)))
                request.complete(withJSON: recordJSON)
            } else {
                XCTFail("Opening or deferring the sheet never writes: \(request.request)")
                request.complete(withJSON: "{}", statusCode: 404)
            }
        }, forHost: host)
        addTeardownBlock { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DeferredMockURLProtocol.self]
        let client = APIClient(baseURL: URL(string: "https://\(host)")!, session: URLSession(configuration: configuration))
        let updates = UpdateNotificationCenterViewModel(server: client.baseURL, client: client)
        if tracking {
            let tab = updates.beginUpdate()
            await updates.followUpdate(tabID: tab, notificationID: id)
        } else {
            await updates.refresh()
        }
        XCTAssertEqual(updates.updating?.id, id, "The sheet shows the record")
        return updates
    }
}
