#if DEBUG
import Foundation
import os

extension UITestFixtureURLProtocol {
    static let cronRunningElsewhereJobID = "fixture-cron-gateway"
    static let cronResponseWrapping = OSAllocatedUnfairLock<Bool?>(initialState: false)
    static let cronCompletionReads = OSAllocatedUnfairLock<Set<String>>(initialState: [])
    private static let completionJobID = "fixture-digest"
    private static let completionStore = "fixture-profile"
    static let firstCompletionExecutionID = "fixture-digest-execution-a"
    static let secondCompletionExecutionID = "fixture-digest-execution-b"
    private static let completionTime = "2026-11-10T12:00:00Z"
    private static let completionSeconds = 1_794_312_000
    private static let completionTitle = "Release digest"

    static func cronCompletionResponse(for request: URLRequest) -> Data? {
        guard let url = request.url else { return nil }
        let runs = [
            (secondCompletionExecutionID, "00000000-0000-4000-8000-000000000132", "failed"),
            (firstCompletionExecutionID, "00000000-0000-4000-8000-000000000131", "succeeded")
        ]
        func notification(_ run: (String, String, String), unread: Bool) -> [String: Any] {
            let (executionID, noticeID, outcome) = run
            return [
                "id": noticeID, "kind": "cron_completion", "phase": outcome, "severity": "info",
                "persistent": false, "requires_acknowledgement": false, "actions": [],
                "destination": [
                    "key": "tasks.history", "label": "Open task history", "job_id": completionJobID,
                    "profile": completionStore, "execution_id": executionID
                ],
                "title": completionTitle, "message": outcome == "failed" ? "Scheduled run failed." : "Scheduled run completed.",
                "created_at": completionTime, "updated_at": completionTime,
                "unread": unread, "active": false, "requires_interaction": false, "can_dismiss": true
            ]
        }
        let reads = cronCompletionReads.withLock { $0 }
        let unread = runs.count { !reads.contains($0.1) }
        switch (request.httpMethod, url.path) {
        case ("GET", "/api/update-notifications"):
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
            let optedIn = query?.contains(URLQueryItem(name: "cron_completions", value: "1")) == true
            return json([
                "scope_id": "cron-fixture", "notifications": optedIn ? runs.map { notification($0, unread: !reads.contains($0.1)) } : [],
                "unread_count": optedIn ? unread : 0, "clearable_count": 0, "can_clear": false
            ])
        case ("POST", let path) where path.hasSuffix("/read"):
            guard requestJSON(request)["read"] as? Bool == true,
                  let run = runs.first(where: { path == "/api/update-notifications/\($0.1)/read" }) else { return nil }
            cronCompletionReads.withLock { _ = $0.insert(run.1) }
            return json(notification(run, unread: false))
        case ("GET", "/api/crons"):
            var job = cronWrappingJob(id: completionJobID, name: completionTitle, supported: false, wrapping: nil)
            job["owner_profile"] = completionStore
            job["has_unread_completion"] = unread > 0
            job["completion_notifications"] = runs.map { executionID, noticeID, outcome in
                [
                    "execution_id": executionID, "notification_id": noticeID, "outcome": outcome,
                    "completed_at": completionSeconds, "unread": !reads.contains(noticeID)
                ] as [String: Any]
            }
            return json(["jobs": [job], "ordered": true, "active_profile": completionStore])
        case ("GET", "/api/crons/history"):
            return json([
                "runs": [["filename": "fixture-digest.md", "size": 23, "modified": completionSeconds]],
                "total": 1, "offset": 0
            ])
        case ("GET", "/api/crons/run"):
            return json(["content": "The fixture digest is ready.", "response": "The fixture digest is ready."])
        case ("GET", let path) where path.hasPrefix("/api/crons/"):
            return cronResponseData(for: request)
        default:
            return nil
        }
    }

    /// Tasks for `--ui-test-unwritable-cron-store` (TAL-835): an unwritable store, a job another process runs (absent
    /// from the status poll, which sees only this server's runs), and a recovered job that keeps its last failure.
    static func cronResponseData(for request: URLRequest) -> Data {
        let body: String
        switch request.url?.path {
        case "/api/crons" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.cronResponseWrappingArgument):
            return cronResponseWrapping.withLock { wrapping in
                json(["ordered": true, "jobs": [
                    cronWrappingJob(id: "fixture-digest", name: "Release digest", supported: true, wrapping: wrapping),
                    cronWrappingJob(id: "fixture-restricted", name: "Restricted digest", supported: true, wrapping: true),
                    cronWrappingJob(id: "fixture-legacy", name: "Legacy digest", supported: false, wrapping: nil)
                ]])
            }
        case "/api/crons/update" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.cronResponseWrappingArgument):
            let update = requestJSON(request)
            guard update["job_id"] as? String == "fixture-digest" else {
                return json(["ok": false, "error": "The server refused this task policy."])
            }
            let changesWrapping = update["wrap_response"] != nil
            let selected = update["wrap_response"] as? Bool
            return cronResponseWrapping.withLock { wrapping in
                if changesWrapping { wrapping = selected }
                return json(["ok": true, "job": cronWrappingJob(
                    id: "fixture-digest", name: "Release digest", supported: true, wrapping: wrapping
                )])
            }
        case "/api/cron/blueprints":
            body = #"{"blueprints":[{"key":"team:brief","title":"Team brief","description":"A daily digest of team releases.","category":"daily","source":"plugin","plugin":"team","schedule_label":"Daily at 09:00","slots":[{"name":"topic","type":"text","label":"Topic","default":null,"options":[],"optional":false,"strict":true,"help":""},{"name":"time","type":"time","label":"Time","default":"09:00","options":[],"optional":false,"strict":true,"help":""}]}]}"#
        case "/api/cron/blueprints/fill":
            body = #"{"draft":{"name":"Team brief","prompt":"Summarize team releases.","schedule":"30 8 * * *","deliver":"local","skills":["summary"]}}"#
        case "/api/crons" where ProcessInfo.processInfo.arguments.contains("--ui-test-cron-blueprints"):
            body = #"{"ordered":true,"active_profile":"default","jobs":[],"unwritable_stores":[]}"#
        case "/api/crons":
            body = """
            {"ordered": true, "active_profile": "default", "jobs": [
              {"id": "\(cronRunningElsewhereJobID)", "name": "Morning digest", "prompt": "Summarize overnight activity.",
               "schedule_display": "0 7 * * *", "schedule_input": "0 7 * * *", "derived_state": "active",
               "deliver": "local", "running": true, "last_failure": null},
              {"id": "fixture-cron-recovered", "name": "Inbox triage", "prompt": "Sort new mail into folders.",
               "schedule_display": "every 2h", "schedule_input": "every 2h", "derived_state": "active",
               "deliver": "local", "last_status": "ok", "last_run_at": 1791000000, "running": false,
               "last_failure": {"at": 1790990000, "detail": "Provider timed out after 120s"}}
            ], "unwritable_stores": [
              {"profile": "default", "store": "/fixture/.hermes/cron", "error": "[Errno 28] No space left on device",
               "fix": "Free disk space on the volume that holds the cron store.", "since": 1790980000}
            ]}
            """
        case "/api/crons/status" where request.url?.query?.contains("job_id=") == true:
            body = #"{"running": false, "elapsed": 0}"#
        case "/api/crons/status":
            body = #"{"running": {}}"#
        case "/api/crons/history":
            body = #"{"runs": [], "total": 0, "offset": 0}"#
        case "/api/crons/recent":
            body = #"{"completions": [], "since": 0}"#
        case "/api/crons/delivery-options":
            body = #"{"platforms": []}"#
        default:
            body = #"{"outputs": []}"#
        }
        return Data(body.utf8)
    }

    private static func cronWrappingJob(id: String, name: String, supported: Bool, wrapping: Bool?) -> [String: Any] {
        var job: [String: Any] = [
            "id": id, "name": name, "prompt": "Summarize releases.", "schedule_input": "0 7 * * *",
            "schedule_display": "0 7 * * *", "derived_state": "active", "deliver": "local"
        ]
        if id == "fixture-digest" {
            job["prompt"] = nil
            job["no_agent"] = true
            job["script"] = "digest.py"
        }
        if supported {
            job["wrap_response_supported"] = true
            job["wrap_response"] = wrapping.map { $0 as Any } ?? NSNull()
        }
        return job
    }
}
#endif
