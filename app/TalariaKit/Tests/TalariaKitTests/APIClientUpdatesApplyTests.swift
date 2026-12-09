import XCTest
@testable import TalariaKit

final class APIClientUpdatesApplyTests: APIClientTestCase {
    func testApplyUpdateRequestHitsEndpointWithWebuiTargetAndDecodesSuccess() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.url?.path, "/api/updates/apply")

            // Confirm the body targets the webui repo (issue #180 scope).
            let body = apiTestBodyData(from: request)
            let decodedBody = try XCTUnwrap(body.flatMap {
                try? JSONSerialization.jsonObject(with: $0) as? [String: Any]
            })
            XCTAssertEqual(decodedBody["target"] as? String, "webui")

            return apiTestJSONResponse("""
            {
              "ok": true,
              "message": "webui updated successfully",
              "target": "webui",
              "restart_scheduled": true
            }
            """, for: request)
        }

        let response = try await client.applyUpdate()

        XCTAssertEqual(response.ok, true)
        XCTAssertEqual(response.outcome, .applying)
    }

    func testServerRecoveryHandoffContinuesFollowingTheSameNotification() throws {
        let response = try decodeApply("""
        { "ok": false, "target": "agent", "recovery_pending": true,
          "notification_id": "00000000-0000-4000-8000-000000001523" }
        """)
        XCTAssertEqual(response.outcome, .applying)
        XCTAssertEqual(response.notificationId, "00000000-0000-4000-8000-000000001523")
    }

    func testAgentRefreshOfferIsNotTreatedAsFailure() throws {
        let response = try APIClient.responseDecoder().decode(
            UpdatesApplyResponse.self, from: sharedContractFixture("agent-update-refresh")
        )

        XCTAssertNotEqual(response.outcome, .failed, "The server is asking for consent to refresh its dashboards")
    }

    func testRestartBlockedResponseIsNotTreatedAsFailure() throws {
        let response = try decodeApply("""
        {
          "ok": false,
          "message": "Cannot update webui while 1 active chat stream is running. Wait for the response to finish, then retry the update.",
          "target": "webui",
          "restart_blocked": true,
          "active_streams": 1,
          "active_runs": 0
        }
        """)

        XCTAssertEqual(response.restartBlocked, true)
        XCTAssertEqual(response.outcome, .restartBlocked)
        XCTAssertTrue(response.displayMessage(default: "fallback").contains("active chat stream"))
    }

    func testWebInterruptDecodesTheSharedOfferAndRefusals() throws {
        let fixture = try XCTUnwrap(
            JSONSerialization.jsonObject(with: sharedContractFixture("web-update-interrupt")) as? [String: [String: Any]]
        )
        let offered = try XCTUnwrap(fixture["offered"])
        let wireOffer = try XCTUnwrap(offered["interrupt_confirmation"] as? [String: Any])
        let decoder = APIClient.responseDecoder()
        let offer = try decoder.decode(UpdatesApplyResponse.self, from: JSONSerialization.data(withJSONObject: offered))
        XCTAssertEqual(offer.outcome, .restartBlocked)
        XCTAssertEqual(offer.interruptConfirmation?.token, wireOffer["token"] as? String)
        XCTAssertEqual(offer.interruptConfirmation?.runs, wireOffer["runs"] as? Int)
        XCTAssertEqual(offer.interruptConfirmation?.expiresAt, wireOffer["expires_at"] as? String)

        for (key, outcome) in [("not_offered", UpdatesApplyResponse.Outcome.restartBlocked),
                               ("interrupt_failed", .failed), ("confirmed", .applying)] {
            let body = try XCTUnwrap(fixture[key])
            let response = try decoder.decode(UpdatesApplyResponse.self, from: JSONSerialization.data(withJSONObject: body))
            XCTAssertEqual(response.outcome, outcome, key)
            XCTAssertNil(response.interruptConfirmation, key)
            XCTAssertEqual(response.notificationId, body["notification_id"] as? String, key)
        }
    }

    func testNotOkResponsesAreFailed() throws {
        for json in [
            #"{ "ok": false, "message": "Update already in progress" }"#,
            #"{ "ok": false, "message": "The local webui repo has unresolved merge conflicts.", "conflict": true }"#,
            #"{ "ok": false, "message": "Fast-forward not possible.", "diverged": true }"#
        ] {
            XCTAssertEqual(try decodeApply(json).outcome, .failed, json)
        }
    }

    func testDisplayMessageFallsBackWhenMessageMissingOrBlank() throws {
        let missing = try decodeApply(#"{ "ok": false }"#)
        XCTAssertEqual(missing.displayMessage(default: "fallback"), "fallback")

        let blank = try decodeApply(#"{ "ok": false, "message": "   " }"#)
        XCTAssertEqual(blank.displayMessage(default: "fallback"), "fallback")

        let present = try decodeApply(#"{ "ok": false, "message": "  boom  " }"#)
        XCTAssertEqual(present.displayMessage(default: "fallback"), "boom")
    }

    func testTolerantDecodingIgnoresUnknownAndMissingFields() throws {
        // Unknown future keys and an otherwise-empty payload must not crash.
        let response = try decodeApply("""
        { "future_key": "ignored", "nested": { "anything": [1, 2, 3] } }
        """)

        XCTAssertNil(response.ok)
        XCTAssertNil(response.message)
        XCTAssertEqual(response.outcome, .failed)

        let malformed = try decodeApply(#"{"restart_blocked":true,"interrupt_confirmation":{"token":"bad","runs":0}}"#)
        XCTAssertEqual(malformed.outcome, .restartBlocked)
        XCTAssertNil(malformed.interruptConfirmation)
    }

    func testUpdateNotificationRequestsUseTypedRoutesAndDecodeServerCapabilities() async throws {
        let notification = """
        {
          "id": "00000000-0000-4000-8000-000000000001",
          "kind": "future_notice",
          "target": null,
          "phase": "attention",
          "severity": "critical",
          "persistent": true,
          "requires_acknowledgement": true,
          "actions": [{"id":"acknowledge","label":"Acknowledge","style":"primary","acknowledges":true}],
          "destination": {"key":"future.destination","label":"Open destination"},
          "title": "Action required",
          "message": "Review this notice.",
          "created_at": "2026-09-26T12:00:00Z",
          "updated_at": "2026-09-26T12:00:00Z",
          "read_at": null,
          "acknowledged_at": null,
          "acknowledged_action_id": null,
          "verified_revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "verified_version": "web-v1.2.3",
          "unread": true,
          "active": false,
          "requires_interaction": true,
          "can_dismiss": false
        }
        """
        let client = makeClient { request in
            let path = try XCTUnwrap(request.url?.path)
            switch path {
            case "/api/update-notifications":
                XCTAssertEqual(request.httpMethod, "GET")
                return apiTestJSONResponse("""
                {"scope_id":"scope-a","notifications":[\(notification)],"unread_count":1,"clearable_count":0,"can_clear":false}
                """, for: request)
            case "/api/update-notifications/clear":
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertEqual(try self.requestJSON(request)["clear"] as? Bool, true)
                return apiTestJSONResponse("""
                {"scope_id":"scope-a","notifications":[\(notification)],"unread_count":1,"clearable_count":0,"can_clear":false}
                """, for: request)
            case "/api/update-notifications/00000000-0000-4000-8000-000000000001/read":
                XCTAssertEqual(try self.requestJSON(request)["read"] as? Bool, true)
                return apiTestJSONResponse(notification.replacingOccurrences(of: "\"read_at\": null", with: "\"read_at\": \"2026-09-26T12:01:00Z\"").replacingOccurrences(of: "\"unread\": true", with: "\"unread\": false"), for: request)
            case "/api/update-notifications/00000000-0000-4000-8000-000000000001/dismiss":
                XCTAssertEqual(try self.requestJSON(request)["dismiss"] as? Bool, true)
                return apiTestJSONResponse(#"{"ok":true}"#, for: request)
            case "/api/update-notifications/00000000-0000-4000-8000-000000000001/actions/acknowledge":
                XCTAssertEqual(try self.requestJSON(request)["perform"] as? Bool, true)
                return apiTestJSONResponse(notification.replacingOccurrences(of: "\"acknowledged_at\": null", with: "\"acknowledged_at\": \"2026-09-26T12:01:00Z\"").replacingOccurrences(of: "\"acknowledged_action_id\": null", with: "\"acknowledged_action_id\": \"acknowledge\"").replacingOccurrences(of: "\"requires_interaction\": true", with: "\"requires_interaction\": false").replacingOccurrences(of: "\"can_dismiss\": false", with: "\"can_dismiss\": true"), for: request)
            default:
                XCTFail("Unexpected path \(path)")
                return apiTestJSONResponse("{}", for: request)
            }
        }

        let listed = try await client.updateNotifications()
        XCTAssertEqual(listed.scopeId, "scope-a")
        XCTAssertEqual(listed.notifications.first?.kind, "future_notice")
        XCTAssertEqual(listed.notifications.first?.destination?.key, "future.destination")
        XCTAssertTrue(listed.notifications.first?.requiresInteraction == true)
        XCTAssertEqual(listed.notifications.first?.verifiedRevision, String(repeating: "a", count: 40))
        XCTAssertEqual(listed.notifications.first?.verifiedVersion, "web-v1.2.3")
        XCTAssertFalse(listed.canClear)
        let read = try await client.readUpdateNotification(id: "00000000-0000-4000-8000-000000000001")
        XCTAssertFalse(read.unread)
        let dismissed = try await client.dismissUpdateNotification(id: "00000000-0000-4000-8000-000000000001")
        XCTAssertTrue(dismissed.ok)
        let cleared = try await client.clearUpdateNotifications()
        XCTAssertFalse(cleared.canClear)
        let acted = try await client.performUpdateNotificationAction(id: "00000000-0000-4000-8000-000000000001", actionID: "acknowledge")
        XCTAssertEqual(acted.acknowledgedActionId, "acknowledge")
        XCTAssertTrue(acted.canDismiss)
    }

    func testSharedAgentWarningNotificationDecodes() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let response = try decoder.decode(UpdateNotificationsResponse.self, from: sharedContractFixture("update-notifications"))
        let warning = try XCTUnwrap(response.notifications.first { $0.kind == "agent_warning" })
        XCTAssertEqual(warning.target, "agent")
        XCTAssertEqual(warning.phase, "active")
        XCTAssertEqual(warning.severity, "warning")
        XCTAssertEqual(warning.title, "Agent warning")
        XCTAssertTrue(warning.message.contains("Home Assistant"))
        XCTAssertTrue(warning.persistent)
        XCTAssertTrue(warning.unread)
        XCTAssertTrue(warning.canDismiss)
        XCTAssertFalse(warning.requiresAcknowledgement)
        XCTAssertTrue(warning.actions.isEmpty)
        XCTAssertNil(warning.destination)
    }

    @MainActor
    func testReadingTheObservedCronExecutionKeepsTheNextExecutionUnread() async throws {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("cron-completion-notifications")) as? [String: Any])
        let destination = try XCTUnwrap(fixture["destination"] as? [String: String])
        let firstExecution = try XCTUnwrap(destination["execution_id"])
        let executions = try XCTUnwrap(fixture["executions"] as? [[String: String]])
        let nextExecution = try XCTUnwrap(executions.first { $0["execution_id"] != firstExecution }?["execution_id"])
        let idA = "00000000-0000-4000-8000-000000001131"
        let idB = "00000000-0000-4000-8000-000000001132"
        let inbox = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("update-notifications")) as? [String: Any])
        let sample = try XCTUnwrap((inbox["notifications"] as? [[String: Any]])?.first)
        func record(_ id: String, execution: String, unread: Bool) -> [String: Any] {
            var row = sample
            row["id"] = id
            row["kind"] = "cron_completion"
            row["destination"] = destination.merging(["execution_id": execution]) { _, value in value }
            row["unread"] = unread
            return row
        }
        func json(_ object: Any) throws -> String {
            String(decoding: try JSONSerialization.data(withJSONObject: object), as: UTF8.self)
        }
        let sentRead = LockedTestValue(false)
        let routes = TestRoutes([
            "GET /api/update-notifications": .reply { request in
                let done = sentRead.value
                let rows = done ? [record(idB, execution: nextExecution, unread: true), record(idA, execution: firstExecution, unread: false)]
                    : [record(idA, execution: firstExecution, unread: true)]
                return apiTestJSONResponse(try json([
                    "scope_id": "cron-scope", "notifications": rows, "unread_count": 1,
                    "clearable_count": rows.count, "can_clear": true
                ]), for: request)
            },
            "POST /api/update-notifications/\(idA)/read": .reply { request in
                XCTAssertEqual(try self.requestJSON(request)["read"] as? Bool, true)
                XCTAssertFalse(sentRead.value)
                // B arrives after the reader chose A, while A's acknowledgement is in flight.
                sentRead.value = true
                return apiTestJSONResponse(try json(record(idA, execution: firstExecution, unread: false)), for: request)
            },
        ], fallback: .reply { request in
                XCTFail("Unexpected cron acknowledgement request: \(request)")
                return apiTestJSONResponse("{}", statusCode: 404, for: request)
        })
        let client = makeClient(handler: routes.handle)
        let model = UpdateNotificationCenterViewModel(server: client.baseURL, client: client)
        await model.refresh()
        XCTAssertEqual(model.notifications.filter(\.unread).map(\.id), [idA])
        let notice = try APIClient.responseDecoder().decode(CronCompletionNotice.self, from: Data(try json([
            "execution_id": firstExecution, "completed_at": 1_794_312_000,
            "outcome": "succeeded", "notification_id": idA, "unread": true
        ]).utf8))

        try await model.markCronCompletionRead(notice) {
            XCTAssertFalse(model.showsUnread(id: idA, unread: true))
        }

        XCTAssertTrue(sentRead.value)
        XCTAssertEqual(model.notifications.filter(\.unread).map(\.id), [idB])
        XCTAssertEqual(model.unreadCount, 1)
    }

    @MainActor
    func testConfirmedCronReadSurvivesUnavailableRefreshes() async throws {
        let fixture = try CronReadFixture()
        let sentRead = LockedTestValue(false)
        let client = makeClient { request in
            switch (request.httpMethod, request.url?.path) {
            case ("GET", "/api/update-notifications"):
                return sentRead.value ? apiTestJSONResponse("{}", statusCode: 503, for: request)
                    : apiTestJSONResponse(fixture.unreadInbox, for: request)
            case ("POST", fixture.readPath):
                XCTAssertFalse(sentRead.value)
                sentRead.value = true
                return apiTestJSONResponse(fixture.readRecord, for: request)
            default:
                XCTFail("Unexpected notification request: \(request)")
                return apiTestJSONResponse("{}", statusCode: 404, for: request)
            }
        }
        let model = UpdateNotificationCenterViewModel(server: client.baseURL, client: client)
        await model.refresh()
        try await model.markCronCompletionRead(fixture.notice) {} // The task read retains its old job.
        XCTAssertTrue(sentRead.value)
        XCTAssertEqual(model.notifications.first?.unread, false)
        XCTAssertEqual(model.unreadCount, 0)
        XCTAssertFalse(model.showsUnreadCompletion(for: fixture.staleJob))
    }

    @MainActor
    func testUnconfirmedCronReadWaitsForASuccessfulReadback() async throws {
        let fixture = try CronReadFixture()
        let sentRead = LockedTestValue(false)
        let canRefresh = LockedTestValue(false)
        let client = makeClient { request in
            switch (request.httpMethod, request.url?.path) {
            case ("GET", "/api/update-notifications"):
                return sentRead.value && !canRefresh.value ? apiTestJSONResponse("{}", statusCode: 503, for: request)
                    : apiTestJSONResponse(fixture.unreadInbox, for: request)
            case ("POST", fixture.readPath):
                XCTAssertFalse(sentRead.value, "Reconciliation must not replay the write")
                sentRead.value = true
                throw URLError(.networkConnectionLost)
            default:
                XCTFail("Unexpected notification request: \(request)")
                return apiTestJSONResponse("{}", statusCode: 404, for: request)
            }
        }
        let model = UpdateNotificationCenterViewModel(server: client.baseURL, client: client)
        await model.refresh()
        do {
            try await model.markCronCompletionRead(fixture.notice) {}
        } catch {
            XCTAssertFalse(APIError.isDefinitiveWriteFailure(error))
        }
        XCTAssertTrue(sentRead.value)
        XCTAssertEqual(model.unreadCount, 0)
        XCTAssertFalse(model.showsUnreadCompletion(for: fixture.staleJob))

        canRefresh.value = true
        await model.refresh()
        XCTAssertEqual(model.unreadCount, 1)
        XCTAssertTrue(model.showsUnreadCompletion(for: fixture.staleJob))
    }

    private struct CronReadFixture {
        let notice: CronCompletionNotice
        let staleJob: CronJob
        let unreadInbox: String
        let readRecord: String
        var readPath: String { "/api/update-notifications/\(notice.notificationId)/read" }

        init() throws {
            let shared = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("cron-completion-notifications")) as? [String: Any])
            let destination = try XCTUnwrap(shared["destination"] as? [String: String])
            let id = "00000000-0000-4000-8000-000000001131"
            let wireNotice: [String: Any] = [
                "execution_id": try XCTUnwrap(destination["execution_id"]), "completed_at": 1_794_312_000,
                "outcome": "succeeded", "notification_id": id, "unread": true
            ]
            let decoder = APIClient.responseDecoder()
            notice = try decoder.decode(CronCompletionNotice.self, from: JSONSerialization.data(withJSONObject: wireNotice))
            staleJob = try decoder.decode(CronJob.self, from: JSONSerialization.data(withJSONObject: [
                "id": try XCTUnwrap(destination["job_id"]), "has_unread_completion": true, "completion_notifications": [wireNotice]
            ]))
            let inbox = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("update-notifications")) as? [String: Any])
            var row = try XCTUnwrap((inbox["notifications"] as? [[String: Any]])?.first)
            row["id"] = id
            row["kind"] = "cron_completion"
            row["destination"] = destination
            row["unread"] = true
            unreadInbox = String(decoding: try JSONSerialization.data(withJSONObject: [
                "scope_id": "cron-scope", "notifications": [row], "unread_count": 1, "clearable_count": 1, "can_clear": true
            ]), as: UTF8.self)
            row["unread"] = false
            readRecord = String(decoding: try JSONSerialization.data(withJSONObject: row), as: UTF8.self)
        }
    }

    func testSharedRecoveringNotificationDecodesWithoutEndingTheUpdate() throws {
        let fixture = try sharedContractFixture("update-notifications")
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let response = try decoder.decode(UpdateNotificationsResponse.self, from: fixture)
        let recovering = try XCTUnwrap(response.notifications.first { $0.phase == "recovering" })
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: fixture) as? [String: Any])
        let rows = try XCTUnwrap(payload["notifications"] as? [[String: Any]])
        let detail = try XCTUnwrap(rows.first { $0["id"] as? String == recovering.id }?["detail"] as? String)
        XCTAssertEqual(recovering.phase, "recovering")
        XCTAssertTrue(recovering.active)
        XCTAssertFalse(recovering.canDismiss)
        XCTAssertEqual(recovering.message, "Attempting recovery")
        XCTAssertEqual(recovering.detail, detail)
    }

    func testUpdateNotificationDecodesMultilineAndNullDetail() throws {
        let fixture = try sharedContractFixture("update-notifications")
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: fixture) as? [String: Any])
        let rows = try XCTUnwrap(payload["notifications"] as? [[String: Any]])
        var row = try XCTUnwrap(rows.first { $0["phase"] as? String == "recovering" })
        let detail = "The gateway did not restart.\nCheck the service log."
        row["phase"] = "failed"
        row["detail"] = detail

        let decoder = APIClient.responseDecoder()
        let failed = try decoder.decode(UpdateNotificationRecord.self, from: JSONSerialization.data(withJSONObject: row))
        XCTAssertEqual(failed.detail, detail)

        row["detail"] = NSNull()
        let withoutDetail = try decoder.decode(UpdateNotificationRecord.self, from: JSONSerialization.data(withJSONObject: row))
        XCTAssertNil(withoutDetail.detail)
    }

    /// TAL-3013: the update and its steps show the server's `duration_ms`; only a record without it falls back to its timestamps.
    func testUpdateDurationIsTheServersAndOlderServersFallBackToTheTimestamps() throws {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("update-progress")) as? [String: [String: Any]])
        var row = try XCTUnwrap(fixture["succeeded"])
        let decoder = APIClient.responseDecoder()
        let decode = { try decoder.decode(UpdateNotificationRecord.self, from: JSONSerialization.data(withJSONObject: $0)) }

        let succeeded = try decode(row)
        XCTAssertEqual(succeeded.durationSeconds, try XCTUnwrap(row["duration_ms"] as? Double) / 1000)
        XCTAssertEqual(succeeded.steps?.map(\.durationSeconds), try XCTUnwrap(row["steps"] as? [[String: Any]]).map { ($0["duration_ms"] as? Double).map { $0 / 1000 } })
        row["duration_ms"] = 50_000
        XCTAssertEqual(try decode(row).durationSeconds, 50)

        // An older server sends no `duration_ms`: the time from `started_at` to `finished_at` (10:00:00 to 10:01:10).
        row.removeValue(forKey: "duration_ms")
        XCTAssertEqual(try decode(row).durationSeconds, 70)
        XCTAssertNil(try decode(XCTUnwrap(fixture["installing"])).durationSeconds)
    }

    func testUpdateNotificationTimestampAcceptsServerFractionalSeconds() {
        XCTAssertNotNil(UpdateNotificationTimestamp.date(from: "2026-09-26T12:00:00.123Z"))
        XCTAssertNotNil(UpdateNotificationTimestamp.date(from: "2026-09-26T12:00:00Z"))
        XCTAssertNil(UpdateNotificationTimestamp.date(from: "not-a-date"))
    }

    @MainActor
    func testUpdateNotificationReadFailureIsAnOrdinaryErrorAndPollingContinues() async throws {
        var requestCount = 0
        let client = makeClient { request in
            requestCount += 1
            return apiTestJSONResponse(#"{"error":"not found"}"#, statusCode: 404, for: request)
        }
        let viewModel = UpdateNotificationCenterViewModel(server: try XCTUnwrap(URL(string: "https://example.test")), client: client)

        await viewModel.refresh()
        await viewModel.refresh()

        XCTAssertEqual(requestCount, 2)
        XCTAssertNotNil(viewModel.lastError)
        XCTAssertNotNil(viewModel.errorMessage)
    }

    /// TAL-1239: events and foregrounding carry fresh notices, so an idle active app asks at most once a minute.
    @MainActor
    func testActiveRefreshAsksAtMostOncePerMinuteAfterForeground() async throws {
        var requestCount = 0
        let viewModel = UpdateNotificationCenterViewModel(server: try XCTUnwrap(URL(string: "https://example.test")), client: makeClient { request in
            requestCount += 1
            return apiTestJSONResponse(#"{"notifications":[],"unread_count":0,"clearable_count":0,"can_clear":false}"#, for: request)
        })
        var elapsed = Duration.zero
        var requestsBeforeWaiting: Int?

        await viewModel.refreshWhileActive(
            sleep: { interval in
                if requestsBeforeWaiting == nil { requestsBeforeWaiting = requestCount }
                elapsed += interval
                if elapsed > .seconds(60) { throw CancellationError() }
            },
            onRefresh: {}
        )

        XCTAssertEqual(requestsBeforeWaiting, 1, "a foreground transition asks once before waiting")
        XCTAssertLessThanOrEqual(requestCount - 1, 1, "60 s of an idle active app asks at most once")
    }

    @MainActor
    func testAnOpenRecoverySurvivesReconnectUntilTheServerReportsSuccess() async throws {
        let shared = try XCTUnwrap(
            JSONSerialization.jsonObject(with: sharedContractFixture("update-notifications")) as? [String: Any]
        )
        let rows = try XCTUnwrap(shared["notifications"] as? [[String: Any]])
        let recovering = try XCTUnwrap(rows.first { $0["phase"] as? String == "recovering" })
        let finished = try XCTUnwrap(rows.first { $0["phase"] as? String == "succeeded" })
        let id = try XCTUnwrap(recovering["id"] as? String)
        var result = finished
        result["id"] = id
        result["target"] = recovering["target"]
        result["steps"] = [["id": "agent_ready", "label": "Hermes Agent 2.0.0 is running", "state": "done"]]
        let finalSteps = try XCTUnwrap(result["steps"] as? [[String: String]])
        func envelope(_ record: [String: Any]) throws -> String {
            var reply = shared
            reply["notifications"] = [record]
            reply["tab_update"] = NSNull()
            return String(decoding: try JSONSerialization.data(withJSONObject: reply), as: UTF8.self)
        }
        let recoveringResponse = try envelope(recovering)
        let finishedResponse = try envelope(result)
        var polls = 0
        let client = makeClient { request in
            XCTAssertEqual(request.url?.path, "/api/update-notifications")
            polls += 1
            switch polls {
            case 1: return apiTestJSONResponse(recoveringResponse, for: request)
            case 2: throw URLError(.networkConnectionLost)
            default: return apiTestJSONResponse(finishedResponse, for: request)
            }
        }
        let model = UpdateNotificationCenterViewModel(server: client.baseURL, client: client)
        let tab = model.beginUpdate()
        await model.followUpdate(tabID: tab, notificationID: id)
        XCTAssertEqual(model.updating?.presentsDialog, true)
        await model.refresh()
        XCTAssertEqual(model.updating?.presentsDialog, true)
        XCTAssertFalse(model.updateTimedOut)
        await model.refresh()
        XCTAssertEqual(model.updating?.closeBehavior, .auto)
        XCTAssertEqual(model.updating?.steps?.map(\.label), finalSteps.compactMap { $0["label"] })
    }

    @MainActor
    func testDeferredGatewayRestartReopensWhenTheServerPresentsItAgain() async throws {
        let data = try sharedContractFixture("update-notifications")
        let shared = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let rows = try XCTUnwrap(shared["notifications"] as? [[String: Any]])
        let waiting = try XCTUnwrap(rows.first { $0["phase"] as? String == "waiting_for_idle" })
        let id = try XCTUnwrap(waiting["id"] as? String)
        var restarting = waiting
        restarting["phase"] = "restarting"
        restarting["active"] = true
        restarting["presents_dialog"] = true
        restarting["dialog_close"] = "none"
        restarting["actions"] = []
        func envelope(_ record: [String: Any]) throws -> String {
            var reply = shared
            reply["notifications"] = [record]
            reply["tab_update"] = NSNull()
            return String(decoding: try JSONSerialization.data(withJSONObject: reply), as: UTF8.self)
        }
        let response = LockedTestValue(try envelope(waiting))
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET", "Restart later changes only the local presentation")
            return apiTestJSONResponse(response.value, for: request)
        }
        let model = UpdateNotificationCenterViewModel(server: client.baseURL, client: client)
        let tab = model.beginUpdate()
        await model.followUpdate(tabID: tab, notificationID: id)
        XCTAssertEqual(model.updating?.closeBehavior, .restartLater)

        model.closeUpdating()
        await model.refresh()
        XCTAssertNil(model.updating)

        response.value = try envelope(restarting)
        await model.refresh()
        XCTAssertEqual(model.updating?.id, id)
        XCTAssertEqual(model.updating?.closeBehavior, .some(.none))
    }

    @MainActor
    func testRestartNowUsesTheServerOfferedActionID() async throws {
        let fixture = try sharedContractFixture("update-notifications")
        let wire = try APIClient.responseDecoder().decode(UpdateNotificationsResponse.self, from: fixture)
        let waiting = try XCTUnwrap(wire.notifications.first { $0.phase == "waiting_for_idle" })
        let action = try XCTUnwrap(waiting.actions.first)
        let raw = try XCTUnwrap(JSONSerialization.jsonObject(with: fixture) as? [String: Any])
        let rows = try XCTUnwrap(raw["notifications"] as? [[String: Any]])
        let record = try XCTUnwrap(rows.first { $0["id"] as? String == waiting.id })
        let response = String(decoding: try JSONSerialization.data(withJSONObject: record), as: UTF8.self)
        let writes = LockedTestValue<[String]>([])
        let client = makeClient { request in
            if request.httpMethod == "GET" {
                XCTAssertEqual(request.url?.path, "/api/update-notifications")
                return apiTestJSONResponse(String(decoding: fixture, as: UTF8.self), for: request)
            }
            XCTAssertEqual(request.httpMethod, "POST")
            writes.value.append(try XCTUnwrap(request.url?.path))
            XCTAssertEqual(try self.requestJSON(request)["perform"] as? Bool, true)
            return apiTestJSONResponse(response, for: request)
        }
        let model = UpdateNotificationCenterViewModel(server: client.baseURL, client: client)

        await model.perform(action, for: waiting)

        XCTAssertEqual(writes.value, ["/api/update-notifications/\(waiting.id)/actions/\(action.id)"])
    }

    private func decodeApply(_ json: String) throws -> UpdatesApplyResponse {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(UpdatesApplyResponse.self, from: Data(json.utf8))
    }

    private func requestJSON(_ request: URLRequest) throws -> [String: Any] {
        let data = try XCTUnwrap(apiTestBodyData(from: request))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }
}
