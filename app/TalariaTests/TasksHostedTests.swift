import SwiftUI
import XCTest
@testable import Talaria
import TalariaKit

/// The Tasks list and editor render policy and status supplied by the server.
@MainActor
final class TasksHostedTests: XCTestCase {
    func testJobRowShowsTheServersUnreadCompletionMarker() throws {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("cron-completion-notifications")) as? [String: Any])
        let destination = try XCTUnwrap(fixture["destination"] as? [String: String])
        let jobID = try XCTUnwrap(destination["job_id"])
        let job = try decode(CronJob.self, """
        {"id": "\(jobID)", "name": "Digest", "derived_state": "active", "has_unread_completion": true}
        """)
        let window = try hostWindow(CronJobRowView(job: job, isRunning: false, runningElapsed: nil))
        let labels = HostedAccessibility.labels(in: window).joined(separator: "\n")
        XCTAssertTrue(labels.contains("Unread completion"), labels)
    }

    func testNotificationOpensTheNamedTaskExecution() async throws {
        try await assertNotificationOpensNamedExecution(size: HostedSize.phone, screenshot: "cover")
    }

    func testNotificationOpensTheNamedTaskExecutionOnDuoInner() async throws {
        try await assertNotificationOpensNamedExecution(size: HostedSize.duoInner, screenshot: "duo-inner")
    }

    private func assertNotificationOpensNamedExecution(size: CGSize, screenshot: String) async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.cronCompletionNotificationsArgument], for: self)
        let window = try hostWindow(fixture.sessionList(), size: size)
        let bellReady = await awaitCondition { HostedAccessibility.toolbarAction("Notifications", in: window) != nil }
        XCTAssertTrue(bellReady, "The native toolbar did not mount Notifications")
        let bell = try XCTUnwrap(HostedAccessibility.toolbarAction("Notifications", in: window))
        XCTAssertTrue(HostedAccessibility.activate(bell))
        let executionID = UITestFixtureURLProtocol.secondCompletionExecutionID
        let open = try await requireElement(in: window, "The named execution has no inbox destination") {
            HostedAccessibility.identifier(of: $0) == "task-history-\(executionID)"
        }
        attachHostedScreenshot(window, name: "scheduled-completion-inbox-\(screenshot)")
        XCTAssertTrue(HostedAccessibility.activate(open))

        let failed = try await requireElement(in: window, label: "Failed")
        let completed = try await requireElement(in: window, label: "Completed")
        let read = try await requireElement(in: window, label: "Mark run read")
        let frame: (NSObject) -> CGRect = { window.convert($0.accessibilityFrame, from: window.screen.coordinateSpace) }
        let gutter = frame(read).minX - 12
        let points = [
            CGPoint(x: gutter, y: frame(failed).midY),
            CGPoint(x: gutter, y: frame(completed).midY)
        ]
        guard points.allSatisfy(window.bounds.contains) else { return XCTFail("The run rows are outside the viewport") }
        let pixels = windowPixels(window, at: points)
        guard pixels.allSatisfy({ !$0.isEmpty }) else { return XCTFail("Could not sample the displayed runs") }
        let brightness = pixels.map { $0.reduce(0) { $0 + Int($1) } }
        XCTAssertLessThan(brightness[0] + 15, brightness[1], "Only the named failed run should have the accent highlight")
        XCTAssertTrue(UITestFixtureURLProtocol.cronCompletionReads.withLock { $0.isEmpty })
        attachHostedScreenshot(window, name: "scheduled-completion-run-history-\(screenshot)")
    }

    func testStoreBannerShowsOnlyForAnUnwritableStore() throws {
        let stores = try decode([CronStoreHealth].self, """
        [{"profile": "work", "store": "/synthetic/work/cron", "error": "No space left on device",
          "fix": "Free disk space on the store's volume.", "since": null}]
        """)
        let window = try hostWindow(CronStoreHealthBanner(stores: stores))
        let labels = HostedAccessibility.labels(in: window)
        XCTAssertEqual(labels.count, 1, "\(labels)")
        XCTAssertTrue(labels.first?.hasPrefix("Scheduled tasks can't run") == true, "\(labels)")
        XCTAssertTrue(labels.first?.contains("work: No space left on device") == true, "\(labels)")
        XCTAssertTrue(labels.first?.contains("Free disk space on the store's volume.") == true, "\(labels)")

        let healthy = try hostWindow(CronStoreHealthBanner(stores: []))
        XCTAssertEqual(HostedAccessibility.labels(in: healthy), [])
    }

    func testJobRowKeepsItsLastFailureAfterALaterSuccess() throws {
        let job = try decode(CronJob.self, """
        {"id": "job-a", "name": "Digest", "schedule_display": "0 7 * * *", "schedule_input": "0 7 * * *",
         "last_status": "ok", "derived_state": "active",
         "last_failure": {"at": null, "detail": "Provider timed out"}}
        """)
        let window = try hostWindow(CronJobRowView(job: job, isRunning: false, runningElapsed: nil))
        let labels = HostedAccessibility.labels(in: window).joined(separator: "\n")
        XCTAssertTrue(labels.contains("Failed, Provider timed out"), labels)
    }

    func testJobRunningElsewhereReadsAsRunning() throws {
        let job = try decode(CronJob.self, #"{"id": "job-a", "name": "Digest", "derived_state": "active"}"#)
        let window = try hostWindow(CronJobRowView(job: job, isRunning: true, runningElapsed: nil))
        let labels = HostedAccessibility.labels(in: window).joined(separator: "\n")
        XCTAssertTrue(labels.contains("Running"), labels)
        XCTAssertFalse(labels.contains("Elapsed"), "Another process's run has no elapsed time here: \(labels)")
    }

    /// The Tasks list loaded from the fixture server: the store banner, the recovered job's failure and the job another
    /// process runs, counted as running.
    func testTasksListRendersTheServersStoreHealthFailureAndRunElsewhere() async throws {
        let window = try hostWindow(tasksList(try FixtureApp([UITestFixtureEnvironment.unwritableCronStoreArgument], for: self)))

        let banner = try await requireElement(in: window, "No store banner") {
            $0.accessibilityLabel?.hasPrefix("Scheduled tasks can't run") == true
        }
        XCTAssertTrue(banner.accessibilityLabel?.contains("default: [Errno 28] No space left on device") == true)
        _ = try await requireElement(in: window, "The recovered job lost its last failure") {
            $0.accessibilityLabel.map { $0.contains("Failed, ") && $0.contains(" · Provider timed out after 120s") } == true
        }
        _ = try await requireElement(in: window, "The job another process runs is not shown running") {
            $0.accessibilityLabel?.hasPrefix("Morning digest, Running") == true
        }
        _ = try await requireElement(in: window, "The running count leaves out the run elsewhere") {
            $0.accessibilityLabel == "Scheduled Jobs, 1 running"
        }
    }

    func testTasksListWithoutStoreHealthShowsNoBanner() async throws {
        let window = try hostWindow(tasksList(try FixtureApp(for: self)))

        _ = try await requireElement(in: window, label: "No Tasks")
        XCTAssertFalse(HostedAccessibility.labels(in: window).contains { $0.hasPrefix("Scheduled tasks can't run") })
    }

    func testTaskEditorShowsTheServersResponseWrappingOverride() async throws {
        let fixture = try FixtureApp(for: self)
        let job = try decode(CronJob.self, #"{"id":"digest","name":"Digest","prompt":"Summarize releases.","schedule_input":"0 7 * * *","wrap_response_supported":true,"wrap_response":false}"#)
        let window = try hostWindow(CronJobEditorSheet(
            title: "Edit Task", client: fixture.client, draft: CronJobEditorDraft(job: job),
            saveTitle: "Save", isSaving: false, errorMessage: nil, onSave: { _ in false }
        ))
        let picker = try await requireElementScrolling(in: window, "The supported task is missing its Wrap Output picker") {
            HostedAccessibility.identifier(of: $0) == "task-wrap-output"
        }
        XCTAssertTrue([picker.accessibilityLabel, picker.accessibilityValue].compactMap { $0 }
            .contains { $0.localizedCaseInsensitiveContains("Send as Written") })
    }

    func testTaskEditorShowsNotificationControlsAndDisablesToastsWhenBothAreOff() async throws {
        let fixture = try FixtureApp(for: self)
        let job = try decode(
            CronJob.self,
            #"{"id":"digest","name":"Digest","prompt":"Summarize releases.","schedule_input":"0 7 * * *","toast_notifications":true,"notify_on_success":false,"notify_on_failure":false}"#
        )
        let window = try hostWindow(CronJobEditorSheet(
            title: "Edit Task", client: fixture.client, draft: CronJobEditorDraft(job: job),
            saveTitle: "Save", isSaving: false, errorMessage: nil, onSave: { _ in false }
        ))
        _ = try await requireElementScrolling(in: window, "Missing Notify on Success toggle") {
            $0.accessibilityLabel == "Notify on Success"
        }
        _ = try await requireElementScrolling(in: window, "Missing Notify on Failure toggle") {
            $0.accessibilityLabel == "Notify on Failure"
        }
        let toasts = try await requireElementScrolling(in: window, "Missing Toast Notifications toggle") {
            $0.accessibilityLabel == "Toast Notifications"
        }
        XCTAssertTrue(toasts.accessibilityTraits.contains(.notEnabled), "Toast Notifications should be disabled when both notification toggles are off")
        attachHostedScreenshot(window, name: "task-editor-notification-controls")

        let legacyJob = try decode(
            CronJob.self,
            #"{"id":"legacy","name":"Legacy","prompt":"Summarize releases.","schedule_input":"0 7 * * *","toast_notifications":true}"#
        )
        let legacyWindow = try hostWindow(CronJobEditorSheet(
            title: "Edit Task", client: fixture.client, draft: CronJobEditorDraft(job: legacyJob),
            saveTitle: "Save", isSaving: false, errorMessage: nil, onSave: { _ in false }
        ))
        let legacyToasts = try await requireElementScrolling(in: legacyWindow, "Legacy editor missing Toast Notifications toggle") {
            $0.accessibilityLabel == "Toast Notifications"
        }
        XCTAssertFalse(legacyToasts.accessibilityTraits.contains(.notEnabled))
        XCTAssertFalse(HostedAccessibility.labels(in: legacyWindow).contains("Notify on Success"))
        XCTAssertFalse(HostedAccessibility.labels(in: legacyWindow).contains("Notify on Failure"))
    }

    func testTaskEditorKeepsItsDraftWhenTheJobPollLands() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.cronCompletionNotificationsArgument], for: self)
        let advertised = try await fixture.client.crons()
        let serverJob = try XCTUnwrap(advertised.jobs?.first)
        let id = try XCTUnwrap(serverJob.jobId)
        let initial = try decode(CronJob.self, """
        {"id":"\(id)","name":"Before polling","prompt":"Digest the latest releases.","schedule_input":"0 7 * * *"}
        """)
        let model = TaskDetailViewModel(job: initial, runningElapsed: nil, server: fixture.client.baseURL, client: fixture.client)
        let window = try hostWindow(TaskEditorDuringRefresh(model: model, draft: model.takeEditorDraft()))
        let field = try XCTUnwrap(window.firstView(ofType: UITextField.self) { $0.text == initial.displayName })
        field.text = "Draft digest title"
        field.sendActions(for: .editingChanged)
        _ = try await requireElement(in: window) {
            $0.accessibilityLabel == "Save" && !$0.accessibilityTraits.contains(.notEnabled)
        }

        await model.refreshJob()
        XCTAssertEqual(model.job.displayName, serverJob.displayName)
        commitDisplay(of: window)
        XCTAssertNotNil(window.firstView(ofType: UITextField.self) { $0.text == "Draft digest title" })
    }

    private func tasksList(_ fixture: FixtureApp) -> some View {
        NavigationStack {
            TasksView(
                viewModel: TasksViewModel(server: UITestFixtureEnvironment.serverURL, client: fixture.client),
                selection: .constant(nil),
                onAPIError: { _ in }
            )
        }
    }

    private func decode<Value: Decodable>(_ type: Value.Type, _ json: String) throws -> Value {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(type, from: Data(json.utf8))
    }
}

private struct TaskEditorDuringRefresh: View {
    let model: TaskDetailViewModel
    let draft: CronJobEditorDraft

    var body: some View {
        CronJobEditorSheet(
            title: "Edit Task", client: model.client, draft: draft,
            baselineDraft: CronJobEditorDraft(job: model.job), saveTitle: "Save",
            isSaving: false, errorMessage: nil, onSave: { _ in false }
        )
    }
}

/// Button-started reads live and die with their screen, as `.task` reads do (TAL-205).
@MainActor
final class ScreenReadsHostedTests: XCTestCase {
    func testLeavingTheScreenCancelsItsSuspendedRead() throws {
        let reads = ScreenReads()
        let screen = ShownScreen()
        _ = try hostWindow(ShownScreenHost(screen: screen, reads: reads))
        let request = HeldRequest()
        let landed = ReadLog()
        reads.start {
            do { try await request.response(); landed.entries.append("answered") } catch { landed.entries.append("cancelled") }
        }
        settle()
        XCTAssertEqual(landed.entries, [], "The request is still held")

        screen.isShown = false
        XCTAssertTrue(waitUntil { !landed.entries.isEmpty }, "Leaving the screen left its read running")
        XCTAssertEqual(landed.entries, ["cancelled"])
        request.answer()
    }

    func testANewerReadLandsAfterTheOlderOneItSupersedes() throws {
        let reads = ScreenReads()
        _ = try hostWindow(ShownScreenHost(screen: ShownScreen(), reads: reads))
        let older = HeldRequest()
        let landed = ReadLog()
        reads.start {
            // The older response is already on its way: it arrives despite the cancellation.
            try? await older.response(cancellable: false)
            landed.entries.append(Task.isCancelled ? "older, cancelled" : "older")
        }
        settle()
        reads.start { landed.entries.append("newer") }
        settle()
        older.answer()

        XCTAssertTrue(waitUntil { landed.entries.count == 2 }, "Both reads finish: \(landed.entries)")
        XCTAssertEqual(landed.entries, ["older, cancelled", "newer"], "The newer read must cancel the older one and land last")
    }
}

@MainActor
private final class ReadLog {
    var entries: [String] = []
}

@MainActor @Observable
private final class ShownScreen {
    var isShown = true
}

private struct ShownScreenHost: View {
    let screen: ShownScreen
    let reads: ScreenReads

    var body: some View {
        if screen.isShown {
            Color.clear.ownsReads(reads)
        }
    }
}

/// A request held until `answer()`. A cancellable one throws as soon as its caller is cancelled, as URLSession's do.
@MainActor
private final class HeldRequest {
    private var continuation: CheckedContinuation<Void, Error>?

    func response(cancellable: Bool = true) async throws {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation = $0 }
        } onCancel: {
            guard cancellable else { return }
            Task { @MainActor in self.finish(.failure(CancellationError())) }
        }
    }

    func answer() {
        finish(.success(()))
    }

    private func finish(_ result: Result<Void, Error>) {
        continuation?.resume(with: result)
        continuation = nil
    }
}
