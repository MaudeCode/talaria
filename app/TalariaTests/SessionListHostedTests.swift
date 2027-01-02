import SwiftData
import SwiftUI
import XCTest
@testable import Talaria
@testable import TalariaKit

@MainActor
final class SessionSearchLandingHostedTests: XCTestCase {
    func testContentHitOpensAtTheOlderMatchingMessage() async throws {
        let window = try await openSearchHit("history prompt 1874")
        try await requireMatchedMessage(in: window)
        attachHostedScreenshot(window, name: "content-search-landing")
        _ = try await requireElement(in: window, label: "Scroll to latest message")
    }

    func testGestureFreeNavigationKeepsTheReadersNewRowAfterASearchLanding() async throws {
        let chats = ChatViewModelCache()
        let window = try await openSearchHit("history prompt 1874", chats: chats)
        try await requireMatchedMessage(in: window)
        let ready = await awaitCondition {
            window.firstView(ofType: ChatScrollObserver.ObserverView.self)?.coordinator?.scrollPositionController?.isIdle == true
        }
        XCTAssertTrue(ready, "The search placement must finish before the reader navigates")
        let start = try XCTUnwrap(readingRow(in: window))
        let scroll = try XCTUnwrap(mountedTranscriptScrollView(in: window))
        let coordinator = try XCTUnwrap(window.firstView(ofType: ChatScrollObserver.ObserverView.self)?.coordinator)
        let session = SessionSummary(sessionId: UITestFixtureURLProtocol.sessionID, title: UITestFixtureURLProtocol.sessionTitle)
        let chat = chats.chat(for: session, server: UITestFixtureEnvironment.serverURL) {
            XCTFail("The open chat was made again")
            return ChatView.makeViewModel(session: session, server: UITestFixtureEnvironment.serverURL)
        }
        // UIKit keyboard and accessibility navigation change the offset without starting a pan.
        scroll.contentOffset.y += scroll.bounds.height / 2
        // Layout can report the offset again before the observed change is delivered to the transcript.
        coordinator.reportMetrics(delivery: .deferred)
        coordinator.reportMetrics(delivery: .deferred)
        let moved = await awaitCondition { self.readingRow(in: window).map { $0 != start } == true }
        XCTAssertTrue(moved, "The reader must reach a different transcript row")
        let recorded = await awaitCondition {
            self.readingRow(in: window).map { $0 != start && chat.readingRowID == $0 } == true
        }
        XCTAssertTrue(recorded, "Gesture-free navigation must replace the search anchor with the reader’s row. "
            + "Search anchor: \(chat.searchLandingRowID ?? "nil"), bookmark: \(chat.readingRowID ?? "nil"), "
            + "visible row: \(readingRow(in: window) ?? "nil")")
    }

    func testTitleHitOpensAtTheLatestMessage() async throws {
        try await assertOpensAtLatest("ui fixture session")
    }

    func testOutOfRangeHitOpensAtTheLatestMessage() async throws {
        try await assertOpensAtLatest("stale hit")
    }

    func testSelectingAnotherChatCancelsThePendingLanding() async throws {
        let window = try await openSearchHit("history prompt 1874", scenario: [UITestFixtureEnvironment.holdHistoryPageArgument])
        let held = await awaitCondition { UITestFixtureHold.shared.pendingCount == 1 }
        XCTAssertTrue(held, "Opening the search hit must start an older history read")
        try await showNormalList(in: window)
        let other = try await requireElement(in: window) { $0.accessibilityLabel?.hasPrefix("Fixture Session 01") == true }
        XCTAssertTrue(HostedAccessibility.activate(other))
        _ = try await requireElement(in: window, label: "Fixture Session 01 reply")
        let cancelled = await awaitCondition { !UITestFixtureURLProtocol.hasOpenHistoryPage }
        XCTAssertTrue(cancelled, "Switching chats must cancel the old transcript's pending page")
    }

    func testReopeningTheSameChatFromTheNormalListOpensAtTheLatestMessage() async throws {
        let window = try await openSearchHit("history prompt 1874")
        try await requireMatchedMessage(in: window)
        try await showNormalList(in: window)
        let row = try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
        }
        XCTAssertTrue(HostedAccessibility.activate(row))
        try await requireLatestMessage(in: window)
    }

    private func assertOpensAtLatest(_ query: String) async throws {
        let window = try await openSearchHit(query)
        try await requireLatestMessage(in: window)
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Could Not Load Messages"))
    }

    private func requireMatchedMessage(in window: UIWindow) async throws {
        _ = try await requireElement(in: window, "Opening the content hit must page older history and visibly land at History prompt 1874.") {
            $0.accessibilityLabel?.hasPrefix("History prompt 1874.") == true
                && window.bounds.contains(CGPoint(x: $0.accessibilityFrame.midX, y: $0.accessibilityFrame.midY))
        }
    }

    private func requireLatestMessage(in window: UIWindow) async throws {
        _ = try await requireElement(in: window, "The latest reply must be visible") {
            $0.accessibilityLabel?.hasPrefix("History answer 1999.") == true
                && window.bounds.contains(CGPoint(x: $0.accessibilityFrame.midX, y: $0.accessibilityFrame.midY))
        }
    }

    private func showNormalList(in window: UIWindow) async throws {
        try await openSidebar(in: window)
        let close = try await requireElement(in: window, label: "Close search")
        XCTAssertTrue(HostedAccessibility.activate(close))
        _ = try await requireElement(in: window, label: "Search")
    }

    private func openSearchHit(_ query: String, scenario: [String] = [], chats: ChatViewModelCache? = nil) async throws -> UIWindow {
        let fixture = try FixtureApp([UITestFixtureEnvironment.historyPagingArgument] + scenario, for: self)
        let window = try hostWindow(fixture.sessionList(chats: chats), size: HostedSize.phone) { $0.horizontalSizeClass = .compact }
        try await openSidebar(in: window)
        let search = try await requireElement(in: window, label: "Search")
        XCTAssertTrue(HostedAccessibility.activate(search))
        let focused = await awaitCondition { window.firstView(ofType: UITextField.self) { $0.isFirstResponder } != nil }
        XCTAssertTrue(focused, "The sidebar's search field must take focus")
        let field = try XCTUnwrap(window.firstView(ofType: UITextField.self) { $0.isFirstResponder })
        field.insertText(query)
        let answered = await awaitCondition {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.contains("/api/sessions/search") }
        }
        XCTAssertTrue(answered, "The sidebar must search the fixture server")
        let hit = try await requireElement(in: window, "Missing search hit for \(query)") {
            guard let label = $0.accessibilityLabel,
                  label.hasPrefix(UITestFixtureURLProtocol.sessionTitle) else { return false }
            return !["history prompt 1874", "stale hit"].contains(query)
                || label.localizedCaseInsensitiveContains(query)
        }
        attachHostedScreenshot(window, name: "session-search-result")
        XCTAssertTrue(HostedAccessibility.activate(hit))
        return window
    }
}

/// Overflow priorities must reach real bar items, not just an unused policy table (TAL-478).
@MainActor
final class ToolbarPriorityHostedTests: XCTestCase {
    func testHorizontalWorkBadgesKeepHighPriorityInANarrowChat() async throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires horizontal work-item priorities") }
        let scene = try HostedScene.current()
        try XCTSkipUnless(scene.traitCollection.verticalBarEdge == .unspecified, "Requires a horizontal toolbar")
        let window = try await hostFixtureChat(
            ["--ui-test-background-updates", "--ui-test-chat-controls"],
            size: CGSize(width: 320, height: HostedSize.duoInner.height)
        ) {
            $0.horizontalSizeClass = .regular
            $0.verticalSizeClass = .regular
        }
        try XCTSkipUnless(window.traitCollection.verticalBarEdge == .unspecified, "Requires a horizontal toolbar")
        _ = try await requireElement(in: window, label: "Background tasks · 2")
        try await sendFromComposer("Run the deterministic fixture", in: window)
        _ = try await requireElement(in: window, label: "Waiting for control input.")
        try await sendFromComposer("/queue Queued fixture message", in: window)
        _ = try await requireElement(in: window, label: "1 queued")
        let titles = ["Background tasks", "Queued messages"]
        let ready = await awaitCondition { titles.allSatisfy { HostedAccessibility.toolbarItem($0, in: window) != nil } }
        XCTAssertTrue(ready)
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "narrow-horizontal-work-priorities")
        for title in titles {
            let item = try XCTUnwrap(HostedAccessibility.toolbarItem(title, in: window))
            XCTAssertEqual(item.visibilityPriority, .high, "\(title) must retain priority in a crowded horizontal bar")
        }
        XCTAssertEqual(try XCTUnwrap(HostedAccessibility.toolbarItem("Files", in: window)).visibilityPriority, .standard)
    }

    func testHorizontalBarsUseTheApprovedActionPrioritiesOnPhone() async throws {
        try await assertHorizontalBarsUseTheApprovedActionPriorities(size: HostedSize.phone)
    }

    func testHorizontalBarsUseTheApprovedActionPrioritiesOnPad() async throws {
        try await assertHorizontalBarsUseTheApprovedActionPriorities(size: HostedSize.padLandscape)
    }

    private func assertHorizontalBarsUseTheApprovedActionPriorities(size: CGSize) async throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires bar-item visibility priorities") }
        let scene = try HostedScene.current()
        try XCTSkipIf(scene.traitCollection.verticalBarEdge != .unspecified, "Covered by native vertical-bar tests")
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList(), size: size) {
            $0.horizontalSizeClass = size == HostedSize.phone ? .compact : .regular
        }
        try await openSidebar(in: window)
        for title in ["New Chat", "Search", "Settings"] {
            _ = try await requireElement(in: window, label: title)
            XCTAssertEqual(try XCTUnwrap(HostedAccessibility.toolbarItem(title, in: window)).visibilityPriority,
                ["New Chat", "Search"].contains(title) ? .init(higherThan: .high) : .high, title)
        }
        XCTAssertEqual(try XCTUnwrap(HostedAccessibility.toolbarItem("Filters", in: window)).visibilityPriority, .standard)
        XCTAssertNil(HostedAccessibility.toolbarItem("Select Chats", in: window))
        window.isHidden = true
        window.rootViewController = nil
    }

    private func landscapeScene(barBesideDetail: Bool = false) async throws -> UIWindowScene {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the vertical-bar SDK") }
        let scene = try HostedScene.current()
        try XCTSkipUnless(scene.traitCollection.verticalBarEdge != .unspecified, "Requires the Duo cover's native vertical bar")
        // The Duo puts the bar on the trailing edge in landscapeLeft. With a leading bar
        // beside the sidebar, UIKit can give both columns horizontal navigation bars.
        scene.requestGeometryUpdate(.iOS(interfaceOrientations: barBesideDetail ? .landscapeLeft : .landscapeRight))
        let rotated = await awaitCondition { scene.interfaceOrientation == (barBesideDetail ? .landscapeLeft : .landscapeRight) }
        XCTAssertTrue(rotated)
        addTeardownBlock { @MainActor in
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: .portrait))
            let restored = await self.awaitCondition { scene.interfaceOrientation == .portrait }
            XCTAssertTrue(restored)
        }
        let vertical = await awaitCondition { scene.traitCollection.verticalBarEdge != .unspecified }
        XCTAssertTrue(vertical, "The landscape Duo did not expose its native vertical bar")
        return scene
    }

    func testChatPrioritiesReachTheNativeToolbar() async throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the vertical-bar SDK") }
        _ = try await landscapeScene()
        let fixture = try FixtureApp(["--ui-test-goal"], for: self)
        let session = try await fixture.session()
        let model = ChatViewModel(
            session: session, server: UITestFixtureEnvironment.serverURL, client: fixture.client,
            liveActivityManager: SpyChatLiveActivityManager()
        )
        let activated = await model.submitGoal(args: "status")
        XCTAssertTrue(activated)
        let window = try hostWindow(fixture.chat(session, viewModel: model), size: HostedSize.duoOuterLandscape)
        _ = try await requireElement(in: window, label: "Files")
        let ready = await awaitCondition { HostedAccessibility.toolbarItem("Goal", in: window) != nil }
        XCTAssertTrue(ready, "Items: \(HostedAccessibility.toolbarItems(in: window).map { $0.title ?? $0.accessibilityLabel ?? "?" })")
        attachHostedScreenshot(window, name: "duo-chat-priorities")
        XCTAssertEqual(try XCTUnwrap(HostedAccessibility.toolbarItem("Goal", in: window)).visibilityPriority, .high)
        XCTAssertEqual(try XCTUnwrap(HostedAccessibility.toolbarItem("Files", in: window)).visibilityPriority, .high)
    }

    /// TAL-2560: opening a chat that has a companion page puts Companion Page in the vertical bar where another chat
    /// has Files. Like Files, it lets the bar infer its axis: a vertical preference made the Duo's bar grow a
    /// screen-sized glass over the transcript on every switch into such a chat.
    func testTheCompanionPageItemLetsTheVerticalBarInferItsAxis() async throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the vertical-bar SDK") }
        _ = try await landscapeScene()
        let fixture = try FixtureApp(["--ui-test-chat-companion"], for: self)
        let window = try hostWindow(fixture.sessionList(), size: HostedSize.duoOuterLandscape) {
            $0.horizontalSizeClass = .regular
            $0.verticalSizeClass = .regular
        }
        try await openSidebar(in: window)
        let row = try await requireElement(in: window, "Missing deterministic session fixture") {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
        }
        HostedAccessibility.activate(row)
        try await sendFromComposer("Write the demo files", in: window)
        let shown = await awaitCondition { HostedAccessibility.toolbarItem("Companion Page", in: window) != nil }
        XCTAssertTrue(shown, "Items: \(HostedAccessibility.toolbarItems(in: window).map { $0.title ?? $0.accessibilityLabel ?? "?" })")
        XCTAssertEqual(try XCTUnwrap(HostedAccessibility.toolbarItem("Companion Page", in: window)).axisBehavior, .automatic)
    }

    /// The vertical bar's badged work items replace their chips above the composer (TAL-1542). The keyboard folds those
    /// items into the bar's overflow menu, so the chips return while the composer is focused.
    func testVerticalBarWorkItemsReplaceTheirComposerChips() async throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the vertical-bar SDK") }
        _ = try await landscapeScene()
        let fixture = try FixtureApp(["--ui-test-background-updates", "--ui-test-chat-controls"], for: self)
        let session = try await fixture.session()
        let model = ChatViewModel(
            session: session, server: UITestFixtureEnvironment.serverURL, client: fixture.client,
            liveActivityManager: SpyChatLiveActivityManager()
        )
        await model.refreshBackgroundTasks()
        await model.dismissBackgroundTask(taskID: "bg-ui")
        XCTAssertEqual(model.pinnedBackgroundTasks.count, 1)
        let window = try hostWindow(fixture.chat(session, viewModel: model), size: HostedSize.duoOuterLandscape)
        let started = await model.sendMessage("Run the deterministic fixture")
        XCTAssertTrue(started)
        _ = try await requireElement(in: window, label: "Stop response")
        try await sendFromComposer("/queue First queued message", in: window)
        try await sendFromComposer("/queue Second queued message", in: window)
        let badged = await awaitCondition {
            HostedAccessibility.toolbarItem("Background tasks", in: window)?.badge?.stringValue == "1"
                && HostedAccessibility.toolbarItem("Queued messages", in: window)?.badge?.stringValue == "2"
        }
        XCTAssertTrue(badged, "Items: \(HostedAccessibility.toolbarItems(in: window).map { $0.title ?? $0.accessibilityLabel ?? "?" })")
        _ = try await requireElement(in: window, label: "2 queued")
        window.endEditing(true)
        let stepped = await awaitNoElement(in: window) {
            $0.accessibilityLabel == "Background tasks · 1" || $0.accessibilityLabel == "2 queued"
        }
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "duo-work-items-without-chips")
        XCTAssertTrue(stepped, "The bar already shows background tasks and queued messages")
        HostedAccessibility.activate(try await requireElement(in: window, label: "Message"))
        _ = try await requireElement(in: window, label: "Background tasks · 1")
        _ = try await requireElement(in: window, label: "2 queued")
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "duo-work-chips-while-typing")

        // Delivery outlives pinned rows. The bar follows the server's summary, then disappears when delivery settles.
        let summaries = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("delegation-status")) as? [String: Any])
        let awaiting = try JSONSerialization.data(withJSONObject: try XCTUnwrap(summaries["awaiting_delivery"]))
        UITestFixtureURLProtocol.backgroundDelegationStatus.withLock { $0 = awaiting }
        await model.refreshBackgroundTasks()
        XCTAssertEqual(model.pinnedBackgroundTaskCount, 0)
        window.endEditing(true)
        let reachable = await awaitCondition { HostedAccessibility.toolbarItem("Background tasks", in: window) != nil }
        XCTAssertTrue(reachable)
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "duo-unpinned-awaiting-delivery")
        let delivered = try JSONSerialization.data(withJSONObject: try XCTUnwrap(summaries["available_zero"]))
        UITestFixtureURLProtocol.backgroundDelegationStatus.withLock { $0 = delivered }
        await model.refreshBackgroundTasks()
        let deliveredHidden = await awaitCondition { HostedAccessibility.toolbarItem("Background tasks", in: window) == nil }
        XCTAssertTrue(deliveredHidden, "Delivered work must leave the Duo bar")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "1 awaiting delivery"))
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "duo-delivered-work-hidden")
        _ = await model.cancelActiveStream()
    }

    /// A badge cannot say "Outcome unknown", so that chip stays beside the vertical bar until the input settles.
    func testVerticalBarKeepsTheUnknownOutcomeChip() async throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the vertical-bar SDK") }
        _ = try await landscapeScene()
        let window = try await hostFixtureChat([UITestFixtureURLProtocol.ownerChatArgument], size: HostedSize.duoOuterLandscape)
        HostedAccessibility.activate(try await requireElement(in: window, label: "Outcome unknown"))
        HostedAccessibility.activate(try await requireElement(in: window, label: "Discard"))
        let reduced = await awaitCondition {
            HostedAccessibility.toolbarItem("Queued messages", in: window)?.badge?.stringValue == "1"
        }
        XCTAssertTrue(reduced, "Discard must reduce the owner queue badge")
        HostedAccessibility.activate(try await requireElement(in: window, label: "Done"))
        let closed = await awaitCondition { window.rootViewController?.presentedViewController == nil }
        XCTAssertTrue(closed)
        let gone = await awaitNoElement(in: window) { $0.accessibilityLabel == "1 queued" || $0.accessibilityLabel == "Outcome unknown" }
        XCTAssertTrue(gone, "A settled queue shows only the bar's badge")
    }

    /// A window created at another display's size suppresses the scene's vertical bar. Keep the
    /// native window and lay it out at the requested width before opening the fixture chat.
    @available(iOS 27.1, *)
    private func openVerticalBarChat(inner: Bool) async throws -> UIWindow {
        let scene = try await landscapeScene(barBesideDetail: inner)
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList(), size: scene.coordinateSpace.bounds.size) {
            $0.horizontalSizeClass = inner ? .regular : .compact
            $0.verticalSizeClass = inner ? .regular : .compact
        }
        if inner {
            window.frame.size = HostedSize.duoInnerLandscape
            window.layoutIfNeeded()
        }
        XCTAssertNotEqual(window.traitCollection.verticalBarEdge, .unspecified)
        try await openSidebar(in: window)
        let row = try await requireElement(in: window) { $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true }
        XCTAssertTrue(HostedAccessibility.activate(row))
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        if inner {
            let split = try XCTUnwrap(HostedAccessibility.splitViewController(under: window.rootViewController))
            let detail = try XCTUnwrap(split.viewController(for: .secondary))
            XCTAssertEqual(detail.traitCollection.verticalBarEdge, .trailing, "The chat must own the vertical bar")
        }
        return window
    }

    /// Only a split view's detail column moves into the vertical bar, so beside one the sidebar's actions join the detail
    /// column instead of keeping a horizontal row over the list (TAL-1528).
    func testSidebarActionsJoinTheDetailColumnBesideTheVerticalBar() async throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the vertical-bar SDK") }
        let window = try await openVerticalBarChat(inner: true)
        try await openSidebar(in: window)
        let split = try XCTUnwrap(HostedAccessibility.splitViewController(under: window.rootViewController))
        let sidebar = try XCTUnwrap(split.viewController(for: .primary))
        let detail = try XCTUnwrap(split.viewController(for: .secondary))
        func titles(under column: UIViewController) -> Set<String> {
            Set(HostedAccessibility.toolbarItems(under: column).compactMap { $0.title ?? $0.accessibilityLabel })
        }
        let moved = await awaitCondition { Set(["Sidebar", "New Chat", "Notifications", "Settings"]).isSubset(of: titles(under: detail)) }
        XCTAssertTrue(moved, "detail=\(titles(under: detail)), sidebar=\(titles(under: sidebar))")
        XCTAssertTrue(titles(under: sidebar).contains("Search"))
        XCTAssertTrue(titles(under: sidebar).contains("Filters"))
        XCTAssertTrue(titles(under: sidebar).isDisjoint(with: ["New Chat", "Settings", "Notifications"]))
        attachHostedScreenshot(window, name: "duo-inner-toolbar-ownership")
    }

    func testChatMoreFoldsBeforeTheBellOnDuoInnerLandscape() async throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the vertical-bar SDK") }
        let window = try await openVerticalBarChat(inner: true)
        func moreItem() -> UIBarButtonItem? {
            HostedAccessibility.toolbarItems(in: window).first { $0.accessibilityIdentifier == "chat-session-actions-more" }
        }
        let ready = await awaitCondition { moreItem() != nil }
        XCTAssertTrue(ready)
        let more = try XCTUnwrap(moreItem())
        let bell = try XCTUnwrap(HostedAccessibility.toolbarItem("Notifications", in: window))
        XCTAssertEqual(more.visibilityPriority, .low)
        XCTAssertEqual(bell.visibilityPriority, .init(higherThan: .high))
        XCTAssertLessThan(more.visibilityPriority.rawValue, bell.visibilityPriority.rawValue)
        _ = try await requireElement(in: window, label: "Notifications")
    }

    func testChatsPrioritiesReachTheNativeToolbar() async throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the vertical-bar SDK") }
        let window = try await openVerticalBarChat(inner: false)
        for title in ["Notifications", "New Chat"] {
            _ = try await requireElement(in: window, label: title)
            XCTAssertEqual(try XCTUnwrap(HostedAccessibility.toolbarItem(title, in: window)).visibilityPriority,
                           .init(higherThan: .high), title)
        }
        try await openSidebar(in: window)
        for title in ["Search", "Settings", "Close navigation"] {
            _ = try await requireElement(in: window, label: title)
            XCTAssertEqual(try XCTUnwrap(HostedAccessibility.toolbarItem(title, in: window)).visibilityPriority,
                           title == "Search" ? .init(higherThan: .high) : .high, title)
        }
        XCTAssertNil(HostedAccessibility.toolbarItem("New Chat", in: window), "The drawer must not duplicate the chat's compose action")
        XCTAssertEqual(try XCTUnwrap(HostedAccessibility.toolbarItem("Filters", in: window)).visibilityPriority, .standard)
        XCTAssertNil(HostedAccessibility.toolbarItem("Select Chats", in: window))
        attachHostedScreenshot(window, name: "duo-sidebar-priorities")
    }
}

/// The Chats list and a reopened chat, hosted in process against the UI fixture (TAL-856): the row actions and the
/// selection bar a user reaches, and what a reopen or relaunch paints from the offline cache before the server answers.
/// The row swipe that reveals Archive is a system gesture; the phone check covers it (`app/docs/phone-checks.md`).
@MainActor
final class SessionListHostedTests: XCTestCase {
    func testHandoffFollowsTheOpenChatAndEndsWhenItCloses() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.forkSessionArgument], for: self)
        var current: NSUserActivity?
        let restore = try [
            (#selector(NSUserActivity.becomeCurrent), true),
            (#selector(NSUserActivity.resignCurrent), false),
            (#selector(NSUserActivity.invalidate), false),
        ].map { selector, begins in
            let method = try XCTUnwrap(class_getInstanceMethod(NSUserActivity.self, selector))
            let original = method_getImplementation(method)
            typealias Call = @convention(c) (AnyObject, Selector) -> Void
            let call = unsafeBitCast(original, to: Call.self)
            let observer: @convention(block) (NSUserActivity) -> Void = { activity in
                call(activity, selector)
                guard activity.activityType == "house.thezoo.talaria.chat" else { return }
                MainActor.assumeIsolated {
                    if begins { current = activity } else if current === activity { current = nil }
                }
            }
            let replacement = imp_implementationWithBlock(observer)
            method_setImplementation(method, replacement)
            return {
                method_setImplementation(method, original)
                imp_removeBlock(replacement)
            }
        }
        defer { restore.forEach { $0() } }

        let window = try await openChat(fixture, size: HostedSize.phone)
        let base = UITestFixtureEnvironment.serverURL.absoluteString
        let first = "\(base)/open?session=\(UITestFixtureURLProtocol.sessionID)"
        let opened = await awaitCondition { current?.webpageURL?.absoluteString == first }
        XCTAssertTrue(opened, "An open chat should publish its browser URL for Handoff")
        guard opened else { return }
        XCTAssertEqual(current?.isEligibleForHandoff, true)
        attachHostedScreenshot(window, name: "handoff-first-chat")

        fixture.pendingSessionID = UITestFixtureURLProtocol.forkSessionID
        _ = try await requireElement(in: window, label: "Fork fixture reply")
        let fork = "\(base)/open?session=\(UITestFixtureURLProtocol.forkSessionID)"
        let switched = await awaitCondition { current?.webpageURL?.absoluteString == fork }
        XCTAssertTrue(switched, "Handoff should follow the replacement chat")
        attachHostedScreenshot(window, name: "handoff-replacement-chat")

        fixture.pendingDestination = .tasks
        let closed = await awaitCondition { fixture.pendingDestination == nil && current == nil }
        XCTAssertTrue(closed, "Leaving chat should retire its Handoff activity")
    }

    private let sessionTitle = UITestFixtureURLProtocol.sessionTitle

    private func isFixtureRow(_ element: NSObject) -> Bool {
        element.accessibilityLabel?.hasPrefix(sessionTitle) == true
    }

    /// The List cell under the row whose label starts with `title`.
    private func listCell(holding title: String, in window: UIWindow, file: StaticString = #filePath,
                          line: UInt = #line) async throws -> UICollectionViewCell {
        func cells(in view: UIView) -> [UICollectionViewCell] {
            view.subviews.flatMap { ($0 as? UICollectionViewCell).map { [$0] } ?? cells(in: $0) }
        }
        let row = try await requireElement(in: window) { $0.accessibilityLabel?.hasPrefix(title) == true }
        let frame = window.convert(row.accessibilityFrame, from: window.screen.coordinateSpace)
        return try XCTUnwrap(cells(in: window).first { $0.convert($0.bounds, to: window).contains(CGPoint(x: frame.midX, y: frame.midY)) },
                             "No List cell holds \(title)", file: file, line: line)
    }

    private func isSettingsAvatar(_ element: NSObject) -> Bool {
        // The hidden navigation drawer also has a Settings row.
        element.accessibilityLabel == "Settings" &&
            element.accessibilityHint == "Long press to switch servers."
    }

    /// The host's scene on the iPhone Duo simulator's active outer display, where the simulator boots, with the hinge
    /// delivered until the test ends: without it the sidebar opens at a phone's partial width, away from the display's
    /// vertical bar.
    private func requireDuoOuterDisplay() throws -> UIWindowScene {
        try XCTSkipUnless(
            ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] == "iPhone19,4",
            "Requires the iPhone Duo simulator's outer display and hinge"
        )
        let scene = try HostedScene.current()
        let panel = scene.screen.nativeBounds.size
        let viewport = scene.coordinateSpace.bounds.size
        let cover = [HostedSize.duoOuter.width, HostedSize.duoOuter.height].sorted()
        try XCTSkipUnless(
            [panel.width, panel.height].sorted() == cover.map { $0 * scene.screen.nativeScale } &&
                [viewport.width, viewport.height].sorted() == cover,
            "Requires the active iPhone Duo outer display; close and verify the Duo posture before running"
        )
        HostedScene.deliversHinge = true
        addTeardownBlock { @MainActor in HostedScene.deliversHinge = false }
        return scene
    }

    /// The App opens on the Duo's outer display with the hinge already there. Its first drawer, before any fold, fills
    /// the display rather than taking a phone's partial width (TAL-2226).
    func testDuoOuterSidebarFillsTheDisplayOnItsFirstOpenBeforeAnyFold() async throws {
        let scene = try requireDuoOuterDisplay()
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList(), size: scene.coordinateSpace.bounds.size)
        try await openSidebar(in: window)
        let drawer = try XCTUnwrap(window.rootViewController?.firstDescendant(ofType: AppSidebarController.self))
        let available = drawer.view.bounds.width - drawer.view.safeAreaInsets.left - drawer.view.safeAreaInsets.right
        let fills = await awaitCondition { drawer.revealWidth == available }
        attachHostedScreenshot(window, name: "duo-outer-first-sidebar")
        XCTAssertTrue(fills, "The first sidebar is \(drawer.revealWidth) of the outer display's \(available) points")
    }

    func testSettingsAvatarJoinsTheDuoVerticalToolbar() async throws {
        let scene = try requireDuoOuterDisplay()
        let fixture = try FixtureApp(for: self)
        addTeardownBlock { @MainActor in
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: .portrait))
            let restored = await self.awaitCondition { scene.interfaceOrientation == .portrait }
            XCTAssertTrue(restored, "Portrait must be restored before the next hosted test starts")
        }
        UserDefaults.standard.set(true, forKey: SectionVisibilitySettings.sidebarFeedbackKey)
        defer { UserDefaults.standard.removeObject(forKey: SectionVisibilitySettings.sidebarFeedbackKey) }
        for orientation: UIInterfaceOrientationMask in [.portrait, .landscapeRight] {
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: orientation))
            let rotated = await awaitCondition {
                orientation == .portrait ? scene.interfaceOrientation == .portrait : scene.interfaceOrientation == .landscapeRight
            }
            XCTAssertTrue(rotated, "The native scene must reach the requested orientation")
            let window = try hostWindow(fixture.sessionList(), size: scene.coordinateSpace.bounds.size)
            try await openSidebar(in: window)
            _ = try await requireElement(in: window, where: isSettingsAvatar)
            _ = try await requireElement(in: window, label: "Close navigation")
            // SwiftUI can publish toolbar accessibility before its native axis transition settles.
            _ = await awaitCondition {
                guard let settings = HostedAccessibility.elements(in: window).first(where: self.isSettingsAvatar),
                      let notifications = HostedAccessibility.element(in: window, label: "Close navigation") else { return false }
                return abs(settings.accessibilityFrame.midX - notifications.accessibilityFrame.midX) <= 1
            }
            let settings = try XCTUnwrap(HostedAccessibility.elements(in: window).first(where: isSettingsAvatar))
            let notifications = try XCTUnwrap(HostedAccessibility.element(in: window, label: "Close navigation"))
            let feedback = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "sidebar-send-feedback" }
            attachHostedScreenshot(window, name: orientation == .portrait ? "duo-settings-portrait" : "duo-settings-landscape")
            XCTAssertEqual(settings.accessibilityFrame.midX, notifications.accessibilityFrame.midX, accuracy: 1,
                "Settings must share the vertical bar with the drawer toggle instead of keeping a horizontal bar")
            XCTAssertGreaterThan(abs(settings.accessibilityFrame.midY - notifications.accessibilityFrame.midY), 20)
            XCTAssertEqual(feedback.accessibilityFrame.midX, settings.accessibilityFrame.midX, accuracy: 1)
            XCTAssertLessThan(feedback.accessibilityFrame.maxY, settings.accessibilityFrame.minY,
                              "Send Feedback must sit above the Settings cog on the Duo vertical bar")
            XCTAssertEqual(settings.accessibilityHint, "Long press to switch servers.")
            window.isHidden = true
            window.rootViewController = nil
        }
    }

    func testCenteredStatesUseTheTrailingAndBottomPanes() throws {
        let size = CGSize(width: 900, height: 900)
        for (name, fold, center) in [
            ("book", CGRect(x: 430, y: 0, width: 40, height: 900), CGPoint(x: 685, y: 450)),
            ("tabletop", CGRect(x: 0, y: 330, width: 900, height: 40), CGPoint(x: 450, y: 635))
        ] {
            var geometry = DivisionRegionGeometry()
            geometry.frame = CGRect(origin: .zero, size: size)
            geometry.divisions = [fold]
            let window = try hostWindow(
                Button("Try Again") {}.foldAvoidingPlacement().ignoresSafeArea()
                    .environment(\.divisionRegionGeometry, geometry), size: size)
            let button = try XCTUnwrap(HostedAccessibility.element(in: window, label: "Try Again"))
            let frame = window.convert(button.accessibilityFrame, from: nil)
            XCTAssertEqual(frame.midX, center.x, accuracy: 1)
            XCTAssertEqual(frame.midY, center.y, accuracy: 1)
            XCTAssertFalse(frame.intersects(fold))
            attachHostedScreenshot(window, name: "centered-state-\(name)")
            window.isHidden = true
            window.rootViewController = nil
        }
    }

    func testSettingsAvatarOpensSettingsOverTheOpenSidebar() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        let sidebar = try XCTUnwrap(window.rootViewController?.firstDescendant(ofType: AppSidebarController.self)?.children[0].view)
        HostedAccessibility.activate(try await requireElement(in: window, where: isSettingsAvatar))
        _ = try await requireElement(in: window) {
            HostedAccessibility.identifier(of: $0) == "settings-user-profile"
        }
        let presented = await awaitCondition { window.rootViewController?.presentedViewController?.isBeingPresented == false }
        XCTAssertTrue(presented)
        commitDisplay(of: window)
        XCTAssertFalse(sidebar.accessibilityElementsHidden, "Settings must open over the drawer without closing it (TAL-2250)")
    }

    /// The drawer stays open under the sheet, so dismissing it shows no close-and-reopen slide (TAL-2250).
    func testSidebarFeedbackOpensTheSharedFormOverTheOpenSidebarOnPhone() async throws {
        try await assertSidebarFeedbackOpensTheSharedFormOverTheOpenSidebar(name: "phone", size: HostedSize.phone)
    }

    func testSidebarFeedbackOpensTheSharedFormOverTheOpenSidebarOnDuoInner() async throws {
        try await assertSidebarFeedbackOpensTheSharedFormOverTheOpenSidebar(name: "duo-inner", size: HostedSize.duoInner)
    }

    private func assertSidebarFeedbackOpensTheSharedFormOverTheOpenSidebar(name: String, size: CGSize) async throws {
        defer { UserDefaults.standard.removeObject(forKey: SectionVisibilitySettings.sidebarFeedbackKey) }
        let fixture = try FixtureApp(for: self)
        UserDefaults.standard.set(true, forKey: SectionVisibilitySettings.sidebarFeedbackKey)
        let window = try hostWindow(fixture.sessionList(), size: size)
        try await openSidebar(in: window)
        let feedback = await awaitElement(in: window) { HostedAccessibility.identifier(of: $0) == "sidebar-send-feedback" }
        let button = try XCTUnwrap(feedback, "An open sidebar must offer Send Feedback beside Settings")
        let drawer = try XCTUnwrap(window.rootViewController?.firstDescendant(ofType: AppSidebarController.self))
        // The drawer hides its sidebar from VoiceOver exactly while it is closed; a tiled column disables it.
        let drawerOpen = { drawer.isEnabled && drawer.children[0].view.accessibilityElementsHidden == false }
        let opened = drawerOpen()
        if name == "phone" { XCTAssertTrue(opened, "The phone's sidebar must be the open overlay drawer") }
        attachHostedScreenshot(window, name: "sidebar-feedback-\(name)")
        HostedAccessibility.activate(button)
        _ = try await requireElement(in: window, label: "Include diagnostics")
        let presented = await awaitCondition { window.rootViewController?.presentedViewController?.isBeingPresented == false }
        XCTAssertTrue(presented)
        commitDisplay(of: window)
        XCTAssertEqual(drawerOpen(), opened, "Presenting feedback must leave the drawer open under the sheet")
        XCTAssertNotNil(HostedAccessibility.toolbarItem("Send", in: window))
        XCTAssertNil(HostedAccessibility.element(in: window, identifier: "settings-user-profile"))
        HostedAccessibility.activate(try XCTUnwrap(HostedAccessibility.toolbarItem("Cancel", in: window)))
        _ = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "sidebar-send-feedback" }
        XCTAssertEqual(drawerOpen(), opened, "Dismissing feedback must return straight to the open sidebar")
        window.isHidden = true
        window.rootViewController = nil
    }

    func testSidebarFeedbackIsOptInAndControlledByTheNavigationToggle() async throws {
        let fixture = try FixtureApp(for: self)
        let key = "sectionVisibility.sidebarFeedback"
        UserDefaults.standard.removeObject(forKey: key)
        defer { UserDefaults.standard.removeObject(forKey: key) }
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        let initiallyHidden = await awaitNoElement(in: window) { HostedAccessibility.identifier(of: $0) == "sidebar-send-feedback" }
        XCTAssertTrue(initiallyHidden, "The feedback shortcut must stay hidden until its setting is enabled")

        func setPreference(_ enabled: Bool) async throws {
            HostedAccessibility.activate(try await requireElement(in: window, where: isSettingsAvatar))
            attachHostedScreenshot(window, name: "feedback-settings-root")
            HostedAccessibility.activate(try await requireElement(in: window) {
                HostedAccessibility.identifier(of: $0) == "settings-category-navigation"
            })
            let toggle = try await requireElement(in: window) {
                HostedAccessibility.identifier(of: $0) == "settings-sidebar-feedback-toggle"
            }
            if UserDefaults.standard.bool(forKey: key) != enabled {
                XCTAssertTrue(HostedAccessibility.activate(toggle))
            }
            let saved = await awaitCondition { UserDefaults.standard.bool(forKey: key) == enabled }
            XCTAssertTrue(saved, "The native Settings switch must persist the chosen visibility")
            attachHostedScreenshot(window, name: enabled ? "feedback-setting-enabled" : "feedback-setting-disabled")
            HostedAccessibility.activate(try await requireElement(in: window, label: "Close"))
        }

        try await setPreference(true)
        _ = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "sidebar-send-feedback" }
        try await setPreference(false)
        let hiddenAgain = await awaitNoElement(in: window) { HostedAccessibility.identifier(of: $0) == "sidebar-send-feedback" }
        XCTAssertTrue(hiddenAgain, "Turning the preference off must remove the shortcut")
    }

    // One test per section over `assertNavigationSwitchHidesAndRestores(_:)` (TAL-2405): the five together ran over 20 s.
    func testTasksSwitchImmediatelyHidesAndRestoresItsSidebarRow() async throws {
        try await assertNavigationSwitchHidesAndRestores("tasks")
    }

    func testKanbanSwitchImmediatelyHidesAndRestoresItsSidebarRow() async throws {
        try await assertNavigationSwitchHidesAndRestores("kanban")
    }

    func testSkillsSwitchImmediatelyHidesAndRestoresItsSidebarRow() async throws {
        try await assertNavigationSwitchHidesAndRestores("skills")
    }

    func testMemorySwitchImmediatelyHidesAndRestoresItsSidebarRow() async throws {
        try await assertNavigationSwitchHidesAndRestores("memory")
    }

    func testInsightsSwitchImmediatelyHidesAndRestoresItsSidebarRow() async throws {
        try await assertNavigationSwitchHidesAndRestores("insights")
    }

    /// Turns the section's Settings › Navigation switch off, then on, checking its sidebar row after each, with every
    /// optional section visible beside it.
    private func assertNavigationSwitchHidesAndRestores(_ key: String) async throws {
        let keys = ["tasks", "kanban", "skills", "memory", "insights"]
        let fixture = try FixtureApp(for: self)
        for key in keys { UserDefaults.standard.set(true, forKey: "sectionVisibility." + key) }
        defer { for key in keys { UserDefaults.standard.removeObject(forKey: "sectionVisibility." + key) } }
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        for enabled in [false, true] {
            HostedAccessibility.activate(try await requireElement(in: window, where: isSettingsAvatar))
            HostedAccessibility.activate(try await requireElement(in: window) {
                HostedAccessibility.identifier(of: $0) == "settings-category-navigation"
            })
            HostedAccessibility.activate(try await requireElement(in: window) {
                HostedAccessibility.identifier(of: $0) == "settings-navigation-section-" + key
            })
            XCTAssertEqual(UserDefaults.standard.bool(forKey: "sectionVisibility." + key), enabled)
            HostedAccessibility.activate(try await requireElement(in: window, label: "Close"))
            let label = key.prefix(1).uppercased() + key.dropFirst()
            if enabled {
                _ = try await requireElement(in: window, label: label)
            } else {
                let hidden = await awaitNoElement(in: window) { $0.accessibilityLabel == label }
                XCTAssertTrue(hidden, "\(label) must disappear as soon as its switch is off")
            }
            attachHostedScreenshot(window, name: "sidebar-\(key)-\(enabled ? "visible" : "hidden")")
        }
    }

    /// TAL-3122: a plugin source the server groups opens as a collapsed sidebar section of its own, and Settings ›
    /// Navigation offers its display choice in place of the older servers' switches.
    func testAPluginSourceIsACollapsedSidebarGroupWithItsOwnNavigationPicker() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.sidebarSourcesArgument], for: self)
        // Tall enough that Settings › Navigation realizes every row without scrolling while its settings load.
        let window = try hostWindow(fixture.sessionList(), size: CGSize(width: 390, height: 1600))
        try await openSidebar(in: window)
        let isCowtailRow: (NSObject) -> Bool = { $0.accessibilityLabel?.hasPrefix("Fixture Session 04") == true }
        let disclosure = try await requireElement(in: window, label: "Expand Cowtail")
        XCTAssertTrue(HostedAccessibility.elements(in: window).filter(isCowtailRow).isEmpty,
                      "A grouped source's chats stay out of Recents and inside their collapsed group")
        HostedAccessibility.activate(disclosure)
        _ = try await requireElement(in: window, label: "Collapse Cowtail")
        _ = try await requireElement(in: window, where: isCowtailRow)
        attachHostedScreenshot(window, name: "sidebar-cowtail-expanded")

        HostedAccessibility.activate(try await requireElement(in: window, where: isSettingsAvatar))
        HostedAccessibility.activate(try await requireElement(in: window) {
            HostedAccessibility.identifier(of: $0) == "settings-category-navigation"
        })
        let cowtailPicker = try await requireElement(in: window) {
            HostedAccessibility.identifier(of: $0) == "settings-navigation-source-source:cowtail"
        }
        // Each menu picker's chosen mode reads out right after the row's label.
        let elements = HostedAccessibility.elements(in: window)
        let modes = ["cli": "In Recents", "cron": "Expandable section", "source:cowtail": "Expandable section"]
        for (source, mode) in modes {
            let row = elements.firstIndex { HostedAccessibility.identifier(of: $0) == "settings-navigation-source-" + source }
            XCTAssertEqual(row.map { elements[$0 + 1].accessibilityLabel }, mode, source)
        }
        XCTAssertNil(HostedAccessibility.element(in: window, label: SettingsIndex.navigationCronSessions.title),
                     "A server that lists its sources replaces the older switches")
        attachHostedScreenshot(window, name: "settings-navigation-sources")

        // Hiding the source in Settings takes its group out of the sidebar.
        let choices = try await hostedMenuActions(
            try XCTUnwrap(cowtailPicker.accessibilityLabel), readyAction: "Hidden", in: window
        )
        XCTAssertEqual(choices.map(\.title), ["Hidden", "Expandable section", "In Recents"])
        HostedAccessibility.activate(try XCTUnwrap(choices.first { $0.title == "Hidden" }))
        HostedAccessibility.activate(try await requireElement(in: window, label: "Close"))
        let hidden = await awaitNoElement(in: window) {
            $0.accessibilityLabel == "Collapse Cowtail" || isCowtailRow($0)
        }
        XCTAssertTrue(hidden, "A hidden source's group and chats leave the sidebar")
        _ = try await requireElement(in: window) { $0.accessibilityLabel?.hasPrefix("Fixture Session 03") == true }
        window.isHidden = true
        window.rootViewController = nil
    }

    func testFiltersAnnounceTheServerProfileModelLabel() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        _ = try await hostedMenuActions("Filters", readyAction: "Archived Chats", in: window) {
            let profile = try await self.requireElement(in: window) {
                $0.accessibilityLabel?.contains("Research Bot") == true
            }
            let announcement = [profile.accessibilityLabel, profile.accessibilityValue].compactMap { $0 }.joined(separator: " ")
            XCTAssertTrue(announcement.contains("Fixture Model"), "Profile menu accessibility: \(announcement)")
            XCTAssertFalse(announcement.contains("fixture-model"))
        }
    }

    func testFiltersOpenArchivedChatsAtItsExistingRoot() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        let filters = try await requireElement(in: window, label: "Filters")
        let point = window.convert(CGPoint(x: filters.accessibilityFrame.midX, y: filters.accessibilityFrame.midY), from: nil)
        var hit = window.hitTest(point, with: nil)
        while hit != nil && !(hit is UIControl) { hit = hit?.superview }
        let control = try XCTUnwrap(hit as? UIControl)
        control.performPrimaryAction()
        let archived = try await requireElement(in: window) {
            HostedAccessibility.identifier(of: $0) == "sidebar-archived-chats"
        }
        // Read the resolved native menu, then run its actual action after dismissing its presentation.
        let interaction = try XCTUnwrap(control.interactions.compactMap { $0 as? UIContextMenuInteraction }.first)
        var visibleMenu: UIMenu?
        interaction.updateVisibleMenu { menu in
            visibleMenu = menu
            return menu
        }
        let resolved = await awaitCondition { visibleMenu != nil }
        XCTAssertTrue(resolved)
        let action = try XCTUnwrap(HostedAccessibility.menuActions(in: try XCTUnwrap(visibleMenu)).first { $0.title == "Archived Chats" })
        XCTAssertEqual(HostedAccessibility.identifier(of: archived), "sidebar-archived-chats")
        interaction.dismissMenu()
        XCTAssertTrue(HostedAccessibility.activate(action))
        _ = try await requireElement(in: window) { $0.accessibilityLabel?.hasPrefix("Fixture Archived Session,") == true }
        _ = try await requireElement(in: window, label: "Open navigation")
        XCTAssertTrue(window.navigationStacks.allSatisfy { $0.viewControllers.count == 1 })
        attachHostedScreenshot(window, name: "archived-chats-from-filters")
    }

    func testSidebarFeedbackKeepsItsToolbarLayoutUntilTheDrawerFinishesClosing() async throws {
        let fixture = try FixtureApp(for: self)
        UserDefaults.standard.set(true, forKey: SectionVisibilitySettings.sidebarFeedbackKey)
        defer { UserDefaults.standard.removeObject(forKey: SectionVisibilitySettings.sidebarFeedbackKey) }
        let window = try hostWindow(fixture.sessionList(), animationsEnabled: true)
        try await openSidebar(in: window)
        let drawer = try XCTUnwrap(window.rootViewController?.firstDescendant(ofType: AppSidebarController.self))
        let sidebarView = try XCTUnwrap(drawer.children.first?.view)
        let openSettled = await awaitCondition {
            sidebarView.layer.animationKeys()?.isEmpty != false
                && HostedAccessibility.toolbarItem("Send feedback", in: window) != nil
        }
        XCTAssertTrue(openSettled, "The opening drawer never settled with its Send feedback item")
        commitDisplay(of: window)
        let feedback = try XCTUnwrap(HostedAccessibility.toolbarItem("Send feedback", in: window))
        let navigation = try XCTUnwrap(drawer.children.first?.firstDescendant(ofType: UINavigationController.self))
        let toolbar = try XCTUnwrap(navigation.toolbar)
        XCTAssertTrue(HostedAccessibility.toolbarItems(under: navigation).contains { $0 === feedback })
        let height = toolbar.bounds.height
        attachHostedScreenshot(window, name: "feedback-before-close")

        var droppedDuringSlide = false
        var resizedDuringSlide = false
        try await sampleCommittedLayouts(in: window) {
            guard sidebarView.layer.animationKeys()?.isEmpty == false else { return }
            if !HostedAccessibility.toolbarItems(under: navigation).contains(where: { $0 === feedback }) {
                droppedDuringSlide = true
            }
            if abs(toolbar.bounds.height - height) > 1 {
                resizedDuringSlide = true
            }
        } during: {
            HostedAccessibility.activate(try await requireElement(in: window, label: "Close navigation"))
            XCTAssertTrue(HostedAccessibility.toolbarItems(under: navigation).contains { $0 === feedback },
                          "Closing must retain the feedback item while the drawer is still animating")
            XCTAssertEqual(toolbar.bounds.height, height, accuracy: 1,
                           "Closing must not resize the sidebar toolbar during its slide")
            let closed = await awaitCondition {
                sidebarView.layer.animationKeys()?.isEmpty != false
                    && HostedAccessibility.element(in: window, identifier: "sidebar-send-feedback") == nil
                    && !HostedAccessibility.toolbarItems(under: navigation).contains { $0 === feedback }
            }
            XCTAssertTrue(closed, "A fully closed sidebar must finish closing and drop its feedback action")
        }
        XCTAssertFalse(droppedDuringSlide, "Closing must retain the feedback item while the drawer is still animating")
        XCTAssertFalse(resizedDuringSlide, "Closing must not resize the sidebar toolbar during its slide")
        XCTAssertNil(HostedAccessibility.element(in: window, identifier: "sidebar-send-feedback"),
                     "A fully closed sidebar must not expose its feedback action")
        try await openSidebar(in: window)
        _ = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "sidebar-send-feedback" }
    }

    /// A drag that opens the drawer draws its settled toolbar before release, so letting go moves nothing (TAL-2570).
    func testAnOpeningDragDrawsTheSettledSidebarToolbarBeforeRelease() async throws {
        let drawer = try await DrawerDrag(test: self)
        let settled = drawer.layout()
        try await drawer.close()

        drawer.edgePan(.began, 0)
        drawer.edgePan(.changed, 0.6)
        _ = await awaitRenderedQuiet(in: drawer.window) { drawer.layout() }
        attachHostedScreenshot(drawer.window, name: "sidebar-opening-drag")
        XCTAssertEqual(drawer.layout(), settled, "The partly open drawer must draw its settled toolbar and list")
        XCTAssertTrue(drawer.sidebarIsHiddenFromVoiceOver, "The drawer's controls stay out of VoiceOver until it opens")
        XCTAssertEqual(drawer.toggle, "Open navigation", "The drawer opens only on release")

        drawer.edgePan(.ended, 0.6)
        _ = await awaitRenderedQuiet(in: drawer.window) { drawer.layout() }
        XCTAssertFalse(drawer.sidebarIsHiddenFromVoiceOver, "Releasing past halfway opens the drawer")
        XCTAssertEqual(drawer.toggle, "Close navigation")
        XCTAssertEqual(drawer.layout(), settled, "Releasing must not insert the toolbar and move the list")
    }

    /// A cancelled opening drag draws the toolbar while visible and leaves the drawer closed, with its controls and
    /// its search field never taking VoiceOver or keyboard focus (TAL-2570).
    func testACancelledOpeningDragLeavesTheDrawerClosedWithoutTakingFocus() async throws {
        let drawer = try await DrawerDrag(test: self)
        // A search left open reappears with the drawer, and must not take the keyboard while the drag decides.
        let search = try XCTUnwrap(HostedAccessibility.toolbarItem("Search", in: drawer.window))
        XCTAssertTrue(HostedAccessibility.activate(search))
        let focused = await awaitCondition { drawer.focusedField != nil }
        XCTAssertTrue(focused, "The sidebar search never took focus")
        _ = await awaitRenderedQuiet(in: drawer.window) { drawer.layout() }
        let settled = drawer.layout()
        try await drawer.close()
        XCTAssertNil(drawer.focusedField)

        drawer.edgePan(.began, 0)
        drawer.edgePan(.changed, 0.3)
        _ = await awaitRenderedQuiet(in: drawer.window) { drawer.layout() }
        XCTAssertEqual(drawer.layout(), settled, "The partly open drawer must draw its settled toolbar and search")
        XCTAssertTrue(drawer.sidebarIsHiddenFromVoiceOver)
        XCTAssertNil(drawer.focusedField, "An uncommitted drag must not focus the sidebar search")

        drawer.edgePan(.cancelled, 0.3)
        let dismissed = await awaitCondition { drawer.layout().items.isEmpty }
        XCTAssertTrue(dismissed, "The closed drawer must take its toolbar away")
        XCTAssertTrue(drawer.sidebarIsHiddenFromVoiceOver)
        XCTAssertFalse(drawer.contentIsHiddenFromVoiceOver, "The screen keeps VoiceOver after a cancelled drag")
        XCTAssertNil(drawer.focusedField)
        XCTAssertNotNil(HostedAccessibility.toolbarItem("Open navigation", in: drawer.window), "The drawer stays closed")
    }

    func testResizingAnOpenOverlayIntoTilingConsumesDrawerIntentAndRotationCollapsesTheColumn() async throws {
        let fixture = try FixtureApp(for: self)
        UserDefaults.standard.set("all", forKey: SessionSidebarDisclosureSettings.regularLandscapeVisibilityKey)
        let window = try hostWindow(fixture.sessionList(), size: CGSize(width: 850, height: 669)) {
            $0.horizontalSizeClass = .regular
            $0.verticalSizeClass = .regular
        }
        try await openSidebar(in: window)
        _ = try await requireElement(in: window, label: "Close navigation")
        window.frame.size = HostedSize.duoInnerLandscape
        window.layoutIfNeeded()
        let tiled = await awaitCondition {
            HostedAccessibility.splitViewController(under: window.rootViewController)?.displayMode == .oneBesideSecondary
        }
        XCTAssertTrue(tiled, "An open overlay must not suppress a tiled column after resize")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Close navigation"))
        XCTAssertEqual(UserDefaults.standard.string(forKey: SessionSidebarDisclosureSettings.regularLandscapeVisibilityKey), "all")
        window.frame.size = HostedSize.duoInner
        window.layoutIfNeeded()
        let collapsed = await awaitCondition {
            HostedAccessibility.splitViewController(under: window.rootViewController)?.displayMode == .secondaryOnly
        }
        XCTAssertTrue(collapsed, "Portrait must collapse the native primary column, including a late UIKit report")
        try await openSidebar(in: window)
        XCTAssertEqual(HostedAccessibility.splitViewController(under: window.rootViewController)?.displayMode, .secondaryOnly)
        window.frame.size = HostedSize.duoInnerLandscape
        window.layoutIfNeeded()
        let restored = await awaitCondition {
            HostedAccessibility.splitViewController(under: window.rootViewController)?.displayMode == .oneBesideSecondary
        }
        XCTAssertTrue(restored)
    }

    func testSidebarLayoutRejectsTransientDimensionsBeforePresentation() {
        let size = HostedSize.duoInnerLandscape
        var valid = SidebarLayoutInputs()
        valid.sizeClass = .regular
        valid.splitSize = size
        valid.geometry.frame = CGRect(origin: .zero, size: size)
        XCTAssertTrue(valid.isValid)
        // Exercise the admission input, not a zero-sized live UIKit split window.
        for dimension in [CGFloat.zero, -1] {
            for usesWidth in [false, true] {
                var split = valid
                if usesWidth { split.splitSize.width = dimension }
                else { split.splitSize.height = dimension }
                XCTAssertFalse(split.isValid)
                var geometry = valid
                if usesWidth { geometry.geometry.frame.size.width = dimension }
                else { geometry.geometry.frame.size.height = dimension }
                XCTAssertFalse(geometry.isValid)
            }
        }
        valid.sizeClass = nil
        XCTAssertFalse(valid.isValid)
    }

    func testForegroundReturnPreservesTheSettledClosedColumnChoice() async throws {
        try await assertForegroundReturnPreservesTheSettledColumnChoice(isOpen: false)
    }

    func testForegroundReturnPreservesTheSettledOpenColumnChoice() async throws {
        try await assertForegroundReturnPreservesTheSettledColumnChoice(isOpen: true)
    }

    private func assertForegroundReturnPreservesTheSettledColumnChoice(isOpen: Bool) async throws {
        let fixture = try FixtureApp(for: self)
        UserDefaults.standard.set(isOpen ? "all" : "detailOnly", forKey: SessionSidebarDisclosureSettings.regularLandscapeVisibilityKey)
        let scene = HostedScenePhase()
        let size = HostedSize.duoInnerLandscape
        let window = try hostWindow(ScenePhasedSessionList(fixture: fixture, scene: scene), size: size) {
            $0.horizontalSizeClass = .regular
            $0.verticalSizeClass = .regular
        }
        let ready = await awaitCondition {
            guard let split = HostedAccessibility.splitViewController(under: window.rootViewController) else { return false }
            return isOpen ? split.displayMode == .oneBesideSecondary : split.displayMode == .secondaryOnly
        }
        XCTAssertTrue(ready)
        let split = try XCTUnwrap(HostedAccessibility.splitViewController(under: window.rootViewController))
        let original = split.displayMode
        scene.phase = .background
        commitDisplay(of: window)
        scene.phase = .active
        let settledMode = await awaitQuiet { split.displayMode }
        XCTAssertEqual(settledMode, original)
        XCTAssertEqual(UserDefaults.standard.string(forKey: SessionSidebarDisclosureSettings.regularLandscapeVisibilityKey), isOpen ? "all" : "detailOnly")
    }

    func testExplicitNewChatWaitsForSendAndFilesCreatesOnDemand() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window, label: "New Chat"))
        _ = try await requireElement(in: window, label: "Select model")
        try await typeIntoComposer("Unsent draft", in: window)
        try await openSidebar(in: window)
        let compose = try await requireElement(in: window, label: "New Chat")
        XCTAssertFalse(compose.accessibilityTraits.contains(.notEnabled))
        XCTAssertTrue(HostedAccessibility.activate(compose))
        let restored = await awaitCondition { self.composerDraftText(in: window) == "Unsent draft" }
        XCTAssertTrue(restored)
        func creates() -> Int {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == "/api/session/new" }.count }
        }
        XCTAssertEqual(creates(), 0)
        XCTAssertNil(HostedAccessibility.toolbarItem("New Chat", in: window), "An empty chat needs no detail compose item")
        let files = try await requireElement(in: window, label: "Files")
        XCTAssertTrue(HostedAccessibility.activate(files))
        _ = try await requireElement(in: window, label: "Search files")
        XCTAssertEqual(creates(), 1)
        XCTAssertEqual(UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == "/api/chat/start" }.count }, 0)
    }

    func testWaitingImportBannerSitsAboveTheChatNavigationBarOnPhone() async throws {
        try await assertWaitingImportBannerSitsAboveTheChatNavigationBar(size: HostedSize.phone)
    }

    func testWaitingImportBannerSitsAboveTheChatNavigationBarOnPad() async throws {
        try await assertWaitingImportBannerSitsAboveTheChatNavigationBar(size: HostedSize.padLandscape)
    }

    /// A SwiftUI top inset around the UIKit-hosted navigation stacks does not move their bars (TAL-919): every visible
    /// bar starts below the banner, and Open Next still reaches the import queue.
    private func assertWaitingImportBannerSitsAboveTheChatNavigationBar(size: CGSize) async throws {
        let fixture = try FixtureApp(for: self)
        var openedNext = 0
        let window = try hostWindow(fixture.sessionList(hasWaitingSharedImport: true, openNextSharedImport: { openedNext += 1 }),
                                    size: size) {
            $0.horizontalSizeClass = size == HostedSize.phone ? .compact : .regular
        }
        let banner = try await requireElement(in: window, label: "Another shared item is waiting")
        _ = try await requireElement(in: window, label: "Select model")
        func visibleBars() -> [CGRect] {
            window.navigationStacks.map(\.navigationBar)
                .filter { $0.window === window && !$0.isHidden && $0.alpha > 0 }
                .map { $0.convert($0.bounds, to: window) }
                .filter { $0.intersects(window.bounds) && $0.height > 0 }
        }
        let laidOut = await awaitCondition { !visibleBars().isEmpty }
        XCTAssertTrue(laidOut, "\(size): no visible navigation bar")
        let bannerBottom = window.convert(banner.accessibilityFrame, from: window.screen.coordinateSpace).maxY
        attachHostedScreenshot(window, name: "waiting-import-banner-\(Int(size.width))")
        for bar in visibleBars() {
            XCTAssertGreaterThanOrEqual(bar.minY, bannerBottom,
                                        "\(size): bar \(bar) starts above the banner text's bottom \(bannerBottom)")
        }
        HostedAccessibility.activate(try await requireElement(in: window, label: "Open Next"))
        XCTAssertEqual(openedNext, 1)
        if size == HostedSize.phone {
            let closedMinX = window.convert(banner.accessibilityFrame, from: window.screen.coordinateSpace).minX
            try await openSidebar(in: window)
            let slid = await awaitCondition {
                window.convert(banner.accessibilityFrame, from: window.screen.coordinateSpace).minX > closedMinX + 100
            }
            XCTAssertTrue(slid, "The banner must slide aside with the chat when the drawer opens")
            attachHostedScreenshot(window, name: "waiting-import-banner-drawer-open")
        }
        window.isHidden = true
        window.rootViewController = nil
    }

    func testSectionPushedChatKeepsNotificationsOnPhone() async throws {
        try await assertSectionPushedChatKeepsNotifications(size: HostedSize.phone)
    }

    func testSectionPushedChatKeepsNotificationsOnPad() async throws {
        try await assertSectionPushedChatKeepsNotifications(size: HostedSize.padLandscape)
    }

    private func assertSectionPushedChatKeepsNotifications(size: CGSize) async throws {
        let fixture = try FixtureApp(["--ui-test-scheduled-sessions", UITestFixtureEnvironment.forkSessionArgument], for: self)
        let window = try hostWindow(fixture.sessionList(), size: size) {
            $0.horizontalSizeClass = size == HostedSize.phone ? .compact : .regular
        }
        let rootDepth = 1
        let rootBell = await awaitCondition { HostedAccessibility.toolbarItem("Notifications", in: window) != nil }
        XCTAssertTrue(rootBell, "The root must have its notifications toolbar button")
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window, label: "Expand scheduled sessions"))
        HostedAccessibility.activate(try await requireElement(in: window, label: "View all"))
        if size == HostedSize.phone {
            _ = try await requireElement(in: window, label: "Open navigation")
        } else {
            let sidebar = try XCTUnwrap(HostedAccessibility.toolbarItem("Sidebar", in: window))
            XCTAssertTrue(HostedAccessibility.activate(sidebar))
        }
        HostedAccessibility.activate(try await requireElement(in: window, where: isFixtureRow))
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        let pushedBell = await awaitCondition { HostedAccessibility.toolbarItem("Notifications", in: window) != nil }
        XCTAssertTrue(pushedBell, "The section-pushed chat must keep its notifications toolbar button")
        XCTAssertNil(HostedAccessibility.toolbarItem("New Chat", in: window))
        XCTAssertNil(HostedAccessibility.toolbarItem("Settings", in: window))
        let navigation = try XCTUnwrap(HostedAccessibility.titleMenuController(in: window)?.navigationController)
        XCTAssertGreaterThan(navigation.viewControllers.count, rootDepth)
        fixture.pendingSessionID = UITestFixtureURLProtocol.forkSessionID
        let cleared = await awaitCondition {
            navigation.viewControllers.count == rootDepth && fixture.pendingSessionID == nil
        }
        XCTAssertTrue(cleared, "Selecting a root must clear its section path: \(size), count \(navigation.viewControllers.count), root depth \(rootDepth)")
        _ = try await requireElement(in: window, label: "Fork fixture reply")
        XCTAssertTrue(HostedAccessibility.titleMenuController(in: window)?.navigationController === navigation)
        window.isHidden = true
        window.rootViewController = nil
    }

    func testSidebarSectionIsARootAndSettingsIsAModalOverIt() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window, label: "Insights"))
        _ = try await requireElement(in: window, label: "Open navigation")
        XCTAssertTrue(window.navigationStacks.allSatisfy { $0.viewControllers.count == 1 }, "A sidebar section must not push over the previous chat")
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window, where: isSettingsAvatar))
        _ = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "settings-user-profile" }
        let presented = await presentedController(in: window)
        XCTAssertNotNil(presented)
        _ = try await requireElement(in: window, label: "Close")
        HostedAccessibility.activate(try await requireElement(in: window, label: "Appearance"))
        _ = try await requireElement(in: window, label: "Close", "Pushed Settings pages must retain Close")
        HostedAccessibility.activate(try await requireElement(in: window, label: "Close"))
        let dismissed = await awaitCondition { window.rootViewController?.presentedViewController == nil }
        XCTAssertTrue(dismissed)
        // Settings reopens its invoking panel; dismissing it reveals the unchanged Insights root.
        _ = try await requireElement(in: window, label: "Close navigation")
        let close = try XCTUnwrap(HostedAccessibility.toolbarItem("Close navigation", in: window))
        XCTAssertTrue(HostedAccessibility.activate(close))
        _ = try await requireElement(in: window, label: "Open navigation")
        XCTAssertTrue(window.navigationStacks.allSatisfy { $0.viewControllers.count == 1 })
    }

    func testSessionDeepLinkDismissesSettingsAndSettingsLinksRetargetItsModalOnPhone() async throws {
        try await assertSessionDeepLinkDismissesSettingsAndSettingsLinksRetargetItsModal(size: HostedSize.phone)
    }

    func testSessionDeepLinkDismissesSettingsAndSettingsLinksRetargetItsModalOnPad() async throws {
        try await assertSessionDeepLinkDismissesSettingsAndSettingsLinksRetargetItsModal(size: HostedSize.padLandscape)
    }

    private func assertSessionDeepLinkDismissesSettingsAndSettingsLinksRetargetItsModal(size: CGSize) async throws {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList(), size: size)
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window, where: isSettingsAvatar))
        _ = try await requireElement(in: window, label: "Close")
        let presented = await presentedController(in: window)
        let modal = try XCTUnwrap(presented)
        fixture.opensQuotaWidgetSettings = true
        let consumed = await awaitCondition { !fixture.opensQuotaWidgetSettings }
        XCTAssertTrue(consumed)
        _ = try await requireElement(in: window, label: "Close")
        let retargeted = await presentedController(in: window)
        XCTAssertTrue(retargeted === modal, "A Settings link must retarget the current modal")
        fixture.pendingSessionID = UITestFixtureURLProtocol.sessionID
        let dismissed = await awaitCondition { window.rootViewController?.presentedViewController == nil }
        XCTAssertTrue(dismissed, "A session route must not land behind Settings")
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        XCTAssertNil(fixture.pendingSessionID)
        window.isHidden = true
        window.rootViewController = nil
    }

    func testInheritedVerticalAxisIsAvailableOnTheFirstChatBody() async throws {
        let fixture = try FixtureApp(for: self)
        let model = SessionListViewModel(server: UITestFixtureEnvironment.serverURL, client: fixture.client)
        let context = SessionActionContext(
            viewModel: model, actions: fixtureRowActions, onAPIError: { _ in },
            filesInspector: SplitFilesInspector(isPresented: .constant(false), widensChat: false, reportShown: { _ in })
        )
        let recorder = ChatBodyEvaluationRecorder()
        let window = try hostWindow(fixture.chat(try await fixture.session())
            .environment(\.sessionActions, context)
            .environment(\.navigationHasVerticalToolbar, true)
            .environment(\.chatBodyEvaluation, recorder))
        XCTAssertEqual(recorder.counts["toolbar.horizontal", default: 0], 0,
                       "The inherited vertical axis must be available before the first chat body")
        guard recorder.counts["toolbar.horizontal", default: 0] == 0 else { return }
        XCTAssertGreaterThan(recorder.counts["toolbar.vertical", default: 0], 0)
        let more = await awaitCondition {
            HostedAccessibility.toolbarItems(in: window).contains { $0.accessibilityIdentifier == "chat-session-actions-more" }
        }
        XCTAssertTrue(more, "The first inherited-axis presentation must install the chat's More action")
    }

    func testDeepLinkedChatKeepsNavigationStackAndToolbarMountedOnPhone() async throws {
        try await assertDeepLinkedChatKeepsNavigationStackAndToolbarMounted(size: HostedSize.phone)
    }

    func testDeepLinkedChatKeepsNavigationStackAndToolbarMountedOnPad() async throws {
        try await assertDeepLinkedChatKeepsNavigationStackAndToolbarMounted(size: HostedSize.padLandscape)
    }

    private func assertDeepLinkedChatKeepsNavigationStackAndToolbarMounted(size: CGSize) async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.forkSessionArgument, UITestFixtureEnvironment.holdDeepLinkedForkArgument],
                                     for: self)
        let window = try await openChat(fixture, size: size)
        let navigation = try XCTUnwrap(HostedAccessibility.titleMenuController(in: window)?.navigationController)
        let ready = await awaitCondition {
            HostedAccessibility.toolbarItem("Notifications", in: window) != nil
                && HostedAccessibility.toolbarItem("New Chat", in: window) != nil
        }
        XCTAssertTrue(ready)
        attachHostedScreenshot(window, name: "deep-link-before-\(Int(size.width))")
        var samples = 0
        var gaps = Set<String>()
        try await sampleCommittedLayouts(in: window) {
            samples += 1
            let current = HostedAccessibility.titleMenuController(in: window, filled: false)
            if current?.navigationController !== navigation { gaps.insert("navigation controller") }
            if self.composerDraftText(in: window) == nil { gaps.insert("composer") }
            if current?.navigationItem.titleView == nil { gaps.insert("principal title") }
            if current?.navigationItem.largeTitleDisplayMode != .never { gaps.insert("inline title") }
            // The linked chat's bar commits with its content (TAL-2384).
            if HostedAccessibility.element(in: window, identifier: "chat-detail:Fixture Session 01") != nil {
                if current?.navigationItem.title != "Fixture Session 01" { gaps.insert("new chat title") }
                if HostedAccessibility.titleMenuController(in: window) == nil { gaps.insert("title menu") }
                if HostedAccessibility.element(in: window, identifier: "chat-session-actions-title") == nil {
                    gaps.insert("principal title content")
                }
            }
            for title in ["Notifications", "New Chat"] {
                if HostedAccessibility.toolbarItem(title, in: window) == nil { gaps.insert(title) }
            }
            let sidebar = size == HostedSize.phone ? "Open navigation" : "Sidebar"
            if HostedAccessibility.toolbarItem(sidebar, in: window) == nil { gaps.insert(sidebar) }
        } during: {
            fixture.pendingSessionID = UITestFixtureURLProtocol.forkSessionID
            // The chat swaps in from a reply that lands after its request, as on a real network.
            let held = await awaitCondition { UITestFixtureHold.shared.pendingCount == 1 }
            XCTAssertTrue(held, "The deep link must read the linked chat")
            fixture.releaseHeldLoads()
            _ = try await requireElement(in: window, label: "Fork fixture reply")
            let swapTitled = await awaitCondition {
                HostedAccessibility.titleMenuController(in: window)?.navigationItem.title == "Fixture Session 01"
            }
            XCTAssertTrue(swapTitled)
            commitDisplay(of: window)
        }
        XCTAssertGreaterThan(samples, 0, "The transition must sample committed run-loop layouts")
        XCTAssertTrue(gaps.isEmpty, "Root replacement lost: \(gaps.sorted())")
        let titled = await awaitCondition {
            HostedAccessibility.titleMenuController(in: window)?.navigationItem.title == "Fixture Session 01"
        }
        XCTAssertTrue(titled, "The linked chat must take the bar's title and title menu")
        XCTAssertTrue(HostedAccessibility.titleMenuController(in: window)?.navigationController === navigation,
                      "A deep link must replace the chat without rebuilding its NavigationStack")
        XCTAssertNil(fixture.pendingSessionID)
        attachHostedScreenshot(window, name: "deep-link-after-\(Int(size.width))")
        if size == HostedSize.phone {
            let files = try XCTUnwrap(HostedAccessibility.toolbarItem("Files", in: window) as NSObject?
                ?? HostedAccessibility.toolbarAction("Files", in: window))
            HostedAccessibility.activate(files)
            _ = try await requireElement(in: window, label: "Search files")
            fixture.pendingSessionID = UITestFixtureURLProtocol.sessionID
            _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
            XCTAssertEqual(navigation.viewControllers.count, 1, "A root selection must also clear the chat's Files browser")
            XCTAssertTrue(HostedAccessibility.titleMenuController(in: window)?.navigationController === navigation)
        }
        // Sidebar compose and the App Intent route share the same root replacement boundary.
        HostedAccessibility.activate(try XCTUnwrap(HostedAccessibility.toolbarItem("New Chat", in: window)))
        _ = try await requireElement(in: window, label: "Select model")
        XCTAssertTrue(navigation.view.window === window, "New Chat must keep the captured detail stack mounted")
        fixture.requestedNewChat = NewChatRequest()
        let consumed = await awaitCondition { fixture.requestedNewChat == nil }
        XCTAssertTrue(consumed)
        XCTAssertTrue(navigation.view.window === window, "An App Intent must keep the captured detail stack mounted")
        window.isHidden = true
        window.rootViewController = nil
    }

    /// TAL-2564: a cold launch into an uncached linked chat shows that chat loading in every committed frame, while the
    /// link resolves and while its first transcript read is out: never the New Chat root or the empty-conversation prompt.
    func testColdLinkedLaunchShowsTheLinkedChatLoadingUntilItsRowsArrive() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.forkSessionArgument, UITestFixtureEnvironment.holdDeepLinkedForkArgument,
                                      UITestFixtureEnvironment.holdForkTranscriptArgument], for: self)
        fixture.pendingSessionID = UITestFixtureURLProtocol.forkSessionID
        let linked = "chat-detail:Fixture Session 01"
        var window: UIWindow?
        var gaps = Set<String>()
        func held(messages: Bool) -> Bool {
            UITestFixtureHold.shared.pendingRequests.count == 1 && UITestFixtureHold.shared.pendingRequests.allSatisfy {
                ($0.url?.query?.contains("messages=0") == false) == messages
            }
        }
        try await sampleCommittedLayouts(in: try HostedScene.window()) {
            guard let window, window.rootViewController != nil else { return }
            for element in HostedAccessibility.elements(in: window) {
                if let id = HostedAccessibility.identifier(of: element), id.hasPrefix("chat-detail:"), id != linked { gaps.insert(id) }
            }
            if HostedAccessibility.element(in: window, label: "Send a message to start the conversation.") != nil {
                gaps.insert("empty prompt")
            }
            if HostedAccessibility.element(in: window, label: "Loading messages") == nil,
               HostedAccessibility.element(in: window, label: "Fork fixture reply") == nil {
                gaps.insert("loading presentation")
            }
            for title in ["Open navigation", "New Chat"] where HostedAccessibility.toolbarItem(title, in: window) == nil {
                gaps.insert(title)
            }
        } during: {
            window = try hostWindow(fixture.sessionList())
            let lookup = await awaitCondition { held(messages: false) }
            XCTAssertTrue(lookup, "The cold link must look up the linked chat")
            fixture.releaseHeldLoads()
            let transcript = await awaitCondition { held(messages: true) }
            XCTAssertTrue(transcript, "The linked chat must read its transcript")
            let opened = await awaitElement(in: try XCTUnwrap(window)) { HostedAccessibility.identifier(of: $0) == linked }
            XCTAssertNotNil(opened, "The linked chat must open while its transcript loads")
            fixture.releaseHeldLoads()
            _ = try await requireElement(in: try XCTUnwrap(window), label: "Fork fixture reply")
        }
        XCTAssertTrue(gaps.isEmpty, "A cold linked launch drew another route or an empty chat: \(gaps.sorted())")
        XCTAssertNil(fixture.pendingSessionID)
    }

    func testSidebarToolbarHasNoNestedMoreMenu() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        _ = try await requireElement(in: window, label: "Filters")
        func assertNoMore(_ menu: UIMenu, file: StaticString = #filePath, line: UInt = #line) {
            XCTAssertNotEqual(menu.title, "More", file: file, line: line)
            for child in menu.children {
                if let nested = child as? UIMenu { assertNoMore(nested, file: file, line: line) }
            }
        }
        for item in HostedAccessibility.toolbarItems(in: window) {
            XCTAssertNotEqual(item.title, "More")
            if let menu = item.menu { assertNoMore(menu) }
        }
    }

    func testBotChatWidgetLinkOnColdLaunchOpensTheSwitchReplyTip() async throws {
        try await assertBotChatWidgetLinkOpensTheSwitchReplyTip(cold: true)
    }

    func testBotChatWidgetLinkOnWarmLaunchOpensTheSwitchReplyTip() async throws {
        try await assertBotChatWidgetLinkOpensTheSwitchReplyTip(cold: false)
    }

    private func assertBotChatWidgetLinkOpensTheSwitchReplyTip(cold: Bool) async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.botChatArgument, UITestFixtureEnvironment.forkSessionArgument,
                                      UITestFixtureEnvironment.holdBotChatProfileSwitchArgument], for: self)
        let link = try botChatFixtureLink()
        let router = AppIntentRouter()
        if cold { router.requestDeepLink(link) }
        let window = try hostWindow(fixture.root(intentRouter: router))
        if !cold {
            _ = try await requireElement(in: window, label: "Select model")
            router.requestDeepLink(link)
        }
        let switchInFlight = await awaitCondition { self.holdsBotChatProfileSwitch(to: "fixture-work") }
        XCTAssertTrue(switchInFlight, "The widget link must request a switch to fixture-work")
        guard switchInFlight else { return }
        let loading = await awaitElement(in: window, label: "Loading messages")
        XCTAssertNotNil(loading, "An unresolved Bot Chat must show loading while the switch is held")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Send a message to start the conversation."))
        fixture.releaseHeldLoads()
        let switched = await awaitCondition {
            UITestFixtureURLProtocol.activeFixtureProfile == "fixture-work"
        }
        XCTAssertTrue(switched, "The widget link must switch to fixture-work")
        guard switched else { return }
        _ = try await requireElement(in: window, label: "Fork fixture reply")
        attachHostedScreenshot(window, name: cold ? "bot-chat-cold-link" : "bot-chat-warm-link")
    }

    func testBotChatWidgetLinkShowsTheMissingCanonicalChatError() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.holdBotChatProfileSwitchArgument], for: self)
        let router = AppIntentRouter()
        let window = try hostWindow(fixture.root(intentRouter: router))
        _ = try await requireElement(in: window, label: "Select model")
        router.requestDeepLink(try botChatFixtureLink())
        let switchInFlight = await awaitCondition { self.holdsBotChatProfileSwitch(to: "fixture-work") }
        XCTAssertTrue(switchInFlight, "The widget link must request a switch to fixture-work")
        guard switchInFlight else { return }
        fixture.releaseHeldLoads()
        XCTAssertEqual(UITestFixtureURLProtocol.activeFixtureProfile, "fixture-work")
        _ = try await requireElement(in: window, label: "Bot Chat is no longer available for this profile.")
        attachHostedScreenshot(window, name: "bot-chat-unavailable")
    }

    func testBotChatWidgetLinkWaitsForTheSidebarProfileSwitch() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.botChatArgument, UITestFixtureEnvironment.forkSessionArgument,
                                      UITestFixtureEnvironment.holdBotChatProfileSwitchArgument], for: self)
        let server = UITestFixtureEnvironment.serverURL
        let model = SessionListViewModel(server: server, client: fixture.client)
        let window = try hostWindow(fixture.sessionList(viewModel: model))
        let profileLoaded = await awaitCondition { model.profileOptions.contains { $0.name == "fixture-code" } }
        XCTAssertTrue(profileLoaded, "The sidebar must load the profile it will switch to")
        let codingBot = try XCTUnwrap(model.profileOptions.first { $0.name == "fixture-code" })
        let sidebarSwitchTask = Task { await model.switchActiveProfile(codingBot) }
        defer { sidebarSwitchTask.cancel() }
        let sidebarSwitch = await awaitCondition { self.holdsBotChatProfileSwitch(to: "fixture-code") }
        XCTAssertTrue(sidebarSwitch, "The sidebar must start its profile switch")
        guard sidebarSwitch else { return }

        fixture.pendingBotChat = try XCTUnwrap(TalariaDeepLink.botChat(from: botChatFixtureLink()))
        let waiting = await awaitElement(in: window, label: "Loading messages")
        XCTAssertNotNil(waiting, "The widget route must stay pending while the sidebar switch is held")
        XCTAssertFalse(holdsBotChatProfileSwitch(to: "fixture-work"))
        if waiting != nil { attachHostedScreenshot(window, name: "bot-chat-waits-for-profile-switch") }
        fixture.releaseHeldLoads()
        let switched = await sidebarSwitchTask.value
        XCTAssertTrue(switched)

        let widgetSwitch = await awaitCondition { self.holdsBotChatProfileSwitch(to: "fixture-work") }
        XCTAssertTrue(widgetSwitch, "The widget must switch profiles after the sidebar switch completes")
        guard widgetSwitch else { return }
        XCTAssertEqual(UITestFixtureURLProtocol.activeFixtureProfile, "fixture-code")
        fixture.releaseHeldLoads()
        _ = try await requireElement(in: window, label: "Fork fixture reply")
        attachHostedScreenshot(window, name: "bot-chat-after-profile-switch")
    }

    private func holdsBotChatProfileSwitch(to name: String) -> Bool {
        UITestFixtureHold.shared.pendingRequests.contains {
            $0.url?.path == "/api/profile/switch" && UITestFixtureURLProtocol.requestJSON($0)["name"] as? String == name
        }
    }

    private func botChatFixtureLink() throws -> URL {
        var link = URLComponents()
        link.scheme = TalariaDeepLink.newChatURL?.scheme
        link.host = "bot-chat"
        link.queryItems = [URLQueryItem(name: "profile", value: "fixture-work"),
                           URLQueryItem(name: "publisher", value: UITestFixtureEnvironment.serverURL.absoluteString)]
        return try XCTUnwrap(link.url)
    }

    func testPendingPinIsVisibleBeforeTheServerAnswers() async throws {
        let arrived = expectation(description: "pin request held")
        let pinned = LockedTestValue(false)
        let heldPin = LockedTestValue<DeferredMockURLProtocol?>(nil)
        let client = deferredClient { request in
            if request.path == "/api/session/pin" {
                heldPin.value = request
                arrived.fulfill()
            } else {
                request.complete(withJSON: "{\"sessions\":[{\"session_id\":\"pending-row\",\"title\":\"Pending fixture\",\"pinned\":\(pinned.value),\"can_pin\":true,\"source_kind\":\"webui\"}]}")
            }
        }
        let viewModel = SessionListViewModel(server: client.baseURL, client: client)
        _ = await viewModel.load()
        let session = try XCTUnwrap(viewModel.sessions.first)
        let actions = fixtureRowActions
        let window = try hostWindow(ObservedSessionRow(viewModel: viewModel, actions: actions))
        attachHostedScreenshot(window, name: "pending-pin-before")
        let pin = Task { await viewModel.setPinned(true, for: session) }
        await fulfillment(of: [arrived], timeout: 10)
        let pending = await awaitElement(in: window) { $0.accessibilityLabel?.contains(", Pinned") == true }
        XCTAssertNotNil(pending, "The row must display the submitted pin while the write is unresolved")
        XCTAssertFalse(HostedAccessibility.labels(in: window).contains { $0.contains("Pending:") })
        attachHostedScreenshot(window, name: "pending-pin-after")
        XCTAssertNotEqual(viewModel.sessions.first?.pinned, true, "The pending pin must not change canonical grouping")
        pinned.value = true
        let pinRequest = heldPin.value
        heldPin.value = nil
        pinRequest?.complete(withJSON: #"{"ok": true}"#)
        _ = await pin.value
        let cleared = await awaitNoElement(in: window) { $0.accessibilityLabel?.contains("Pending: Pin") == true }
        XCTAssertTrue(cleared)
        XCTAssertEqual(viewModel.sessions.first?.pinned, true)
        XCTAssertNotNil(HostedAccessibility.elements(in: window).first { $0.accessibilityLabel?.contains(", Pinned") == true })
    }

    /// The sidebar captions follow the server's `sidebar_group` rows and `sidebar_groups` list (TAL-1534), never the
    /// row's pin flag; an older server that ships neither keeps the pinned-first boundary captions.
    func testSidebarCaptionsFollowTheServersGroups() async throws {
        let pinnedRow = #"{"session_id":"group-a","title":"Group row A","pinned":true,"source_kind":"webui""#
        let recentRow = #"{"session_id":"group-b","title":"Group row B","pinned":false,"source_kind":"webui""#
        let cases: [(name: String, json: String, captions: Set<String>, inserted: SessionSummary?)] = [
            ("server groups", #"{"sessions":[\#(pinnedRow),"sidebar_group":"pinned"},\#(recentRow),"sidebar_group":"recent"}],"sidebar_groups":[{"kind":"pinned","title":"Pinned"},{"kind":"recent","title":"Recents"}]}"#, ["Pinned", "Recents"], nil),
            // A chat the list inserts after a pinned-only response still opens Recents.
            ("row inserted after a pinned-only list", #"{"sessions":[\#(pinnedRow),"sidebar_group":"pinned"},\#(recentRow),"sidebar_group":"pinned"}],"sidebar_groups":[{"kind":"pinned","title":"Pinned"}]}"#, ["Pinned", "Recents"], SessionSummary(sessionId: "group-c", title: "Group row C")),
            ("server lists no pinned group", #"{"sessions":[\#(pinnedRow),"sidebar_group":"recent"},\#(recentRow),"sidebar_group":"recent"}],"sidebar_groups":[{"kind":"recent","title":"Recents"}]}"#, ["Recents"], nil),
            ("older server", #"{"sessions":[\#(pinnedRow)},\#(recentRow)}]}"#, ["Pinned", "Recents"], nil),
        ]
        for (name, json, captions, inserted) in cases {
            let configuration = URLSessionConfiguration.mocked { request in
                apiTestJSONResponse(request.url?.path == "/api/sessions" ? json : "{}", for: request)
            }
            let server = URL(string: "https://sidebar-groups.test")!
            let viewModel = SessionListViewModel(server: server, client: APIClient(baseURL: server, session: URLSession(configuration: configuration)))
            _ = await viewModel.load()
            XCTAssertEqual(viewModel.sessions.count, 2, name)
            let window = try hostWindow(List {
                SessionListRowsSection(viewModel: viewModel, sessions: viewModel.sessions + (inserted.map { [$0] } ?? []), emptyTitle: "", emptyDescription: nil, isSearchActive: false, searchText: "", selectedSessionID: nil, actions: fixtureRowActions)
            }.environment(\.sessionRowStyle, .sidebar))
            let listed = await awaitElement(in: window) { $0.accessibilityLabel?.hasPrefix("Group row B") == true }
            XCTAssertNotNil(listed, "\(name): rows did not render")
            let shown = Set(HostedAccessibility.labels(in: window).filter { $0 == "Pinned" || $0 == "Recents" })
            XCTAssertEqual(shown, captions, name)
            window.isHidden = true
            window.rootViewController = nil
        }
    }

    /// Each session row's List cell hugs the row, which is what a swipe slides (TAL-2399): 44 pt tall for a sidebar row
    /// and 46 pt for a regular title-only row at the default text size, and ending at a trailing bar's safe-area edge
    /// rather than running underneath the bar. The List reads the row insets from the row it is handed, so wrapping a
    /// row outside them hands it the default insets and every row grows; a List under the bar slides an empty stretch
    /// in before the swipe actions.
    func testSessionRowsKeepTheSidebarListRowInsets() async throws {
        let trailingBar = 60.0
        let server = URL(string: "https://row-insets.test")!
        let viewModel = SessionListViewModel(server: server, client: APIClient(baseURL: server))
        let sessions = [SessionSummary(sessionId: "inset-a", title: "Inset row A"), SessionSummary(sessionId: "inset-b", title: "Inset row B")]
        for (style, rowHeight) in [(SessionRowStyle.sidebar, 44.0), (.regular, 46.0)] {
            let window = try hostWindow(SidebarList {
                SessionListRowsSection(viewModel: viewModel, sessions: sessions, emptyTitle: "", emptyDescription: nil, isSearchActive: false,
                                       searchText: "", selectedSessionID: "inset-a", actions: fixtureRowActions)
            }.environment(\.sessionRowStyle, style))
            // The Duo's vertical bar reserves the trailing edge as safe area.
            window.rootViewController?.additionalSafeAreaInsets.right = trailingBar
            window.layoutIfNeeded()
            settle()
            for title in ["Inset row A", "Inset row B"] {
                let cell = try await listCell(holding: title, in: window)
                XCTAssertEqual(cell.bounds.height, rowHeight, accuracy: 1, "\(style): \(title)'s cell must hug the row, without default list-row insets")
                XCTAssertEqual(cell.convert(cell.bounds, to: window).maxX, window.bounds.width - trailingBar, accuracy: 1.5,
                               "\(style): \(title)'s cell must end at the trailing bar, not run underneath it")
            }
            attachHostedScreenshot(window, name: "\(style) session rows")
            window.isHidden = true
            window.rootViewController = nil
        }
    }

    /// A running chat the server says waits on the user shows its attention mark in place of the live state: an orange
    /// icon in the sidebar row's trailing slot and an orange badge in the regular row, and no green streaming dot or
    /// "Live" badge in either (TAL-760).
    func testSessionRowsShowTheServersAttentionInPlaceOfTheLiveState() async throws {
        let approval = SessionSummary(sessionId: "approval", title: "Waiting approval", isStreaming: true,
                                      attention: SessionAttention(kind: .approval, count: 1))
        let input = SessionSummary(sessionId: "input", title: "Waiting input", isStreaming: true,
                                   attention: SessionAttention(kind: .clarify, count: 1))
        let window = try hostWindow(VStack(spacing: 0) {
            SessionRowView(session: approval, style: .sidebar)
            SessionRowView(session: input, style: .regular)
            Spacer()
        }.background(Color(.systemBackground)))
        let sidebar = try await requireElement(in: window, "The sidebar row is missing") { $0.accessibilityLabel?.hasPrefix("Waiting approval") == true }
        let regular = try await requireElement(in: window, "The regular row is missing") { $0.accessibilityLabel?.hasPrefix("Waiting input") == true }
        XCTAssertEqual(sidebar.accessibilityLabel, "Waiting approval, Approval")
        XCTAssertTrue(regular.accessibilityLabel?.hasPrefix("Waiting input, Input") == true, regular.accessibilityLabel ?? "")
        XCTAssertFalse(regular.accessibilityLabel?.contains("Streaming") == true, regular.accessibilityLabel ?? "")

        // One render for both rows; each is classified by hue over its own frame.
        let frames = [sidebar.accessibilityFrame, regular.accessibilityFrame].map { window.convert($0, from: nil).integral }
        let points = frames.map { frame in
            stride(from: frame.minY, to: frame.maxY, by: 1).flatMap { y in stride(from: frame.minX, to: frame.maxX, by: 1).map { CGPoint(x: $0, y: y) } }
        }
        let pixels = windowPixels(window, at: points.flatMap(\.self))
        attachHostedScreenshot(window, name: "session-row-attention")
        // The attention tint is orange (red over green over blue); the streaming dot and Live badge are green.
        func isOrange(_ p: [UInt8]) -> Bool { p.count >= 3 && Int(p[2]) > Int(p[1]) && Int(p[1]) > Int(p[0]) && Int(p[2]) - Int(p[0]) > 80 }
        func isGreen(_ p: [UInt8]) -> Bool { p.count >= 3 && Int(p[1]) > Int(p[2]) + 40 && Int(p[1]) > Int(p[0]) + 40 }
        var offset = 0
        for (name, rowPoints) in zip(["sidebar", "regular"], points) {
            let row = pixels[offset..<offset + rowPoints.count]
            offset += rowPoints.count
            XCTAssertGreaterThan(row.filter(isOrange).count, 10, "The \(name) row shows no attention mark")
            XCTAssertEqual(row.filter(isGreen).count, 0, "The \(name) row still shows the live state")
        }
    }

    /// Rows that load behind the closed drawer rest clear once it slides in. A swipe slides a row's List cell off its
    /// List's edge; the drawer slides the whole List, which every row once read as a swipe (TAL-2559). The swipe itself
    /// is a system gesture a hosted test cannot drive; the phone check covers its grey shape.
    func testSidebarRowsLoadedBehindTheClosedDrawerRestClearOnceItOpens() async throws {
        let fixture = try FixtureApp(for: self)
        let list = SessionListViewModel(server: UITestFixtureEnvironment.serverURL, client: fixture.client)
        let window = try hostWindow(fixture.sessionList(viewModel: list), size: HostedSize.duoInner)
        let loaded = await awaitCondition { list.sessions.contains { $0.title == "Fixture Session 02" } }
        XCTAssertTrue(loaded, "The fixture chats never loaded")
        // The App lays its rows out behind the closed drawer before anyone opens it.
        let laidOut = await awaitRenderedQuiet(in: window) { list.sessions.count }
        XCTAssertTrue(laidOut)
        try await openSidebar(in: window)
        attachHostedScreenshot(window, name: "duo-sidebar-resting-rows")
        let titles = ["Fixture Session 01", "Fixture Session 02"]
        var points: [CGPoint] = []
        for title in titles {
            let cell = try await listCell(holding: title, in: window)
            let frame = cell.convert(cell.bounds, to: window)
            // Inside the row's rounded shape past its title, and the cell's own background beside the shape.
            points += [CGPoint(x: frame.maxX - 24, y: frame.midY), CGPoint(x: frame.maxX - 6, y: frame.midY)]
        }
        let pixels = windowPixels(window, at: points)
        for (index, title) in titles.enumerated() {
            XCTAssertEqual(pixels[2 * index], pixels[2 * index + 1], "\(title) shows the grey swipe shape at rest")
        }
    }

    /// Archiving a chat removes it and offers Undo, which restores it from the server (TAL-443).
    func testUndoRestoresAnArchivedChat() async throws {
        let fixture = try FixtureApp(["--ui-test-hold-archive-undo"], for: self)
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        let rowFound = await awaitElement(in: window, where: isFixtureRow)
        let row = try XCTUnwrap(rowFound, "Missing deterministic session fixture")
        let archive = try XCTUnwrap(
            row.accessibilityCustomActions?.first { $0.name == "Archive" },
            "The row offers no Archive action"
        )
        XCTAssertTrue(archive.actionHandler?(archive) ?? false, "Archive did not run")

        _ = try await requireElement(in: window, label: "Chat archived", "Archiving did not offer Undo")
        let archived = await awaitNoElement(in: window, where: isFixtureRow)
        XCTAssertTrue(archived, "The archived chat stayed in the list")

        HostedAccessibility.activate(try await requireElement(in: window, label: "Undo"))
        let restored = await awaitElement(in: window, where: isFixtureRow)
        XCTAssertNotNil(restored, "Undo did not restore the chat")
        let toastGone = await awaitNoElement(in: window) { $0.accessibilityLabel == "Chat archived" }
        XCTAssertTrue(toastGone, "The toast stayed after Undo")
    }

    /// Select Chats picks rows, then one confirmed Delete removes them and ends the mode (TAL-627).
    func testSelectingChatsAndDeletingThemEndsSelectChats() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        let listed = await awaitElement(in: window, where: isFixtureRow)
        XCTAssertNotNil(listed, "Missing deterministic session fixture")

        let row = try await requireElement(in: window, where: isFixtureRow)
        let select = try XCTUnwrap(row.accessibilityCustomActions?.first { $0.name == "Select Chats…" },
            "The session context menu offers no Select Chats action")
        XCTAssertTrue(select.actionHandler?(select) ?? false)
        for title in ["Fixture Session 01", "Fixture Session 02"] {
            let rowFound = await awaitElement(in: window) { $0.accessibilityLabel?.hasPrefix(title) == true }
            HostedAccessibility.activate(try XCTUnwrap(rowFound, title))
        }
        _ = try await requireElement(in: window, label: "2 selected")

        HostedAccessibility.activate(try await requireElement(in: window, label: "Delete"))
        let presented = await presentedAlert(in: window)
        let alert = try XCTUnwrap(presented, "Delete asked for no confirmation")
        XCTAssertEqual(alert.title, "Delete 2 Chats?")
        await tapAlert("Delete", in: alert)

        let ended = await awaitNoElement(in: window) { $0.accessibilityLabel == "2 selected" }
        XCTAssertTrue(ended, "Select Chats kept its selection after every chat was deleted")
        _ = try await requireElement(in: window, "Select Chats did not end once every selected chat was deleted") {
            self.isFixtureRow($0) && $0.accessibilityCustomActions?.contains { $0.name == "Select Chats…" } == true
        }
    }

    /// A relaunch paints the chats the App saw last time before `/api/sessions` answers (TAL-437): a second list on the
    /// first one's cache, with the server's answer held.
    func testRelaunchShowsTheLastChatsBeforeTheServerAnswers() async throws {
        let fixture = try FixtureApp(for: self)
        let first = try hostWindow(fixture.sessionList())
        try await openSidebar(in: first)
        let cached = await awaitElement(in: first, where: isFixtureRow)
        XCTAssertNotNil(cached, "Missing deterministic session fixture")
        attachHostedScreenshot(first, name: "session-cache-before-repeat-refresh")
        // Exercise the incremental writer and foreground cleanup in the real build before
        // reopening offline. Neither may lose the last server-selected rows or their order.
        let sessions = try await fixture.client.sessions().sessions ?? []
        try CacheStore.cacheSessions(sessions, serverURL: UITestFixtureEnvironment.serverURL,
            in: fixture.cache.mainContext)
        try CacheStore.maintainCache(in: fixture.cache.mainContext)
        let restoreTarget = try await requireElement(in: first, where: isFixtureRow)
        XCTAssertTrue(HostedAccessibility.activate(restoreTarget))
        _ = try await requireElement(in: first, where: FixtureApp.isLoadedTranscriptRow)
        first.isHidden = true

        FixtureLaunchArguments.scenario.append(UITestFixtureEnvironment.holdSessionListArgument)
        let relaunched = try hostWindow(fixture.sessionList())
        _ = try await requireElement(in: relaunched, where: FixtureApp.isLoadedTranscriptRow)
        XCTAssertNil(HostedAccessibility.element(in: relaunched, label: "Send a message to start the conversation."))
        try await openSidebar(in: relaunched)
        let painted = await awaitElement(in: relaunched, where: isFixtureRow)
        XCTAssertNotNil(painted, "The relaunch did not show the last chats before /api/sessions answered")
        attachHostedScreenshot(relaunched, name: "session-cache-after-repeat-refresh-offline")
        fixture.releaseHeldLoads()
    }

    /// Reopening a chat paints its cached transcript and shows "Syncing messages" until the server answers, and no
    /// stream status competes with it (TAL-436).
    func testReopenedChatShowsSyncingUntilTheServerAnswers() async throws {
        let fixture = try FixtureApp(["--ui-test-hold-transcript-reloads"], for: self)
        let session = try await fixture.session()
        let first = try hostWindow(fixture.chat(session))
        let loaded = await awaitElement(in: first, where: FixtureApp.isLoadedTranscriptRow)
        XCTAssertNotNil(loaded, "The chat's first load never answered")
        first.isHidden = true

        let reopened = try hostWindow(fixture.chat(session))
        _ = try await requireElement(in: reopened, label: "Syncing messages with the server", "The reopened chat never showed Syncing messages")
        XCTAssertNil(HostedAccessibility.element(in: reopened, label: "Hermes is checking the response stream"), "Checking stream competed with Syncing messages")
        XCTAssertNil(HostedAccessibility.element(in: reopened, label: "Hermes is reconnecting the response stream"), "Reconnecting stream competed with Syncing messages")

        // Syncing shows when the reload starts; its request reaches the fixture later (TAL-987).
        await releaseHeldRequest(of: fixture, endingTranscriptReloadHold: true)
        let synced = await awaitNoElement(in: reopened) { $0.accessibilityLabel == "Syncing messages with the server" }
        XCTAssertTrue(synced, "Syncing messages stayed after the server answered")
    }

    func testReopenedToolHeavyChatPaintsItsCompleteRecentWindowWhileDetailIsHeld() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.holdTranscriptReloadsArgument], for: self)
        let session = try await fixture.session()
        // Consume the fixture's first detail; every subsequent detail stays held until release.
        _ = try await fixture.client.session(id: UITestFixtureURLProtocol.sessionID)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let body = try ChatViewModelSendTests.toolHeavyRecentSessionJSON()
        let detail = try XCTUnwrap(decoder.decode(SessionResponse.self, from: Data(body.utf8)).session)
        // The legacy cache exercises the old raw-row crop in the same real build.
        try CacheStore.cacheMessages(
            detail.messages ?? [], serverURL: UITestFixtureEnvironment.serverURL,
            sessionID: UITestFixtureURLProtocol.sessionID, in: fixture.cache.mainContext
        )
        let legacyWindow = try CacheStore.cachedTranscriptWindow(
            serverURL: UITestFixtureEnvironment.serverURL, sessionID: UITestFixtureURLProtocol.sessionID,
            in: fixture.cache.mainContext
        )
        XCTAssertEqual(legacyWindow.messages, Array((detail.messages ?? []).suffix(50)))
        XCTAssertEqual(legacyWindow.messagesOffset, 0)
        XCTAssertNil(legacyWindow.recentMessagesOffset)
        let legacy = try hostWindow(fixture.chat(session))
        _ = try await requireElement(in: legacy, label: "Syncing messages with the server")
        _ = try await requireElement(in: legacy, label: "Recent answer 24")
        attachHostedScreenshot(legacy, name: "legacy-cache-before-sync-phone")
        legacy.isHidden = true
        legacy.rootViewController = nil

        try CacheStore.cacheMessages(
            detail.messages ?? [], serverURL: UITestFixtureEnvironment.serverURL,
            sessionID: UITestFixtureURLProtocol.sessionID, in: fixture.cache.mainContext,
            messagesOffset: detail.messagesOffset, hasOlderMessages: detail.messagesTruncated == true
        )
        let recentWindow = try CacheStore.cachedTranscriptWindow(
            serverURL: UITestFixtureEnvironment.serverURL, sessionID: UITestFixtureURLProtocol.sessionID,
            in: fixture.cache.mainContext
        )
        XCTAssertEqual(recentWindow.messages, detail.messages)
        XCTAssertEqual(recentWindow.messagesOffset, 200)
        XCTAssertEqual(recentWindow.recentMessagesOffset, 200)
        XCTAssertTrue(recentWindow.hasOlderMessages)
        let reopened = try hostWindow(fixture.chat(session))
        _ = try await requireElement(in: reopened, label: "Syncing messages with the server")
        _ = try await requireElement(in: reopened, label: "Recent answer 24")
        let observer = try XCTUnwrap(reopened.firstView(ofType: ChatScrollObserver.ObserverView.self))
        let position = try XCTUnwrap(observer.coordinator?.scrollPositionController)
        var ancestor = observer.superview
        while ancestor != nil, !(ancestor is UIScrollView) { ancestor = ancestor?.superview }
        let recentScroll = try XCTUnwrap(ancestor as? UIScrollView)
        let settled = await awaitCondition { !position.isPreservingPosition }
        XCTAssertTrue(settled)
        position.onHoldAnchor?(ChatTranscriptView.containerID(for: "transcript:200"), .top)
        let oldestIsVisible = await awaitCondition {
            guard let question = HostedAccessibility.element(in: reopened, label: "Recent question 0") else { return false }
            return question.accessibilityFrame.intersects(recentScroll.convert(recentScroll.bounds, to: nil))
        }
        XCTAssertTrue(oldestIsVisible, "The first server row must remain reachable in the cached window before reconciliation")
        _ = try await requireElement(in: reopened, label: "Syncing messages with the server")
        attachHostedScreenshot(reopened, name: "recent-window-before-sync-phone")
        fixture.releaseHeldLoads()
        let synced = await awaitNoElement(in: reopened) { $0.accessibilityLabel == "Syncing messages with the server" }
        XCTAssertTrue(synced)
    }

    /// A server that reports the Agent's `state.db` as corrupt gets one notice above the Chats list that VoiceOver
    /// reads with the server's reason (TAL-830).
    func testChatsListShowsTheServersCorruptAgentStorageNotice() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.corruptAgentStorageArgument], for: self)
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)

        let found = await awaitElement(in: window) { $0.accessibilityLabel?.hasPrefix("Agent session storage is damaged") == true }
        let notice = try XCTUnwrap(found, "No storage notice. Elements: \(HostedAccessibility.labels(in: window))")
        XCTAssertTrue(
            notice.accessibilityLabel?.contains(UITestFixtureEnvironment.corruptAgentStorageReason) == true,
            "VoiceOver does not read the server's reason: \(notice.accessibilityLabel ?? "nil")"
        )
        XCTAssertEqual(HostedAccessibility.elements(in: window, labelContaining: "Agent session storage").count, 1)
    }

    /// Each degraded state reads its own notice with the server's reason, and `ok` or no state shows none (TAL-830).
    func testAgentStorageBannerReadsEachDegradedState() throws {
        let notices: [(AgentStorage.State, String)] = [
            (.corrupt, "Agent session storage is damaged"),
            (.unavailable, "Agent sessions could not be read"),
            (.outdated, "Upgrade hermes-agent to list sessions"),
        ]
        for (state, title) in notices {
            let window = try hostWindow(AgentStorageBanner(storage: AgentStorage(state: state, reason: "Synthetic reason")))
            let labels = HostedAccessibility.labels(in: window)
            XCTAssertEqual(labels.count, 1, "\(state): \(labels)")
            XCTAssertTrue(labels.first?.hasPrefix(title) == true, "\(state): \(labels)")
            XCTAssertTrue(labels.first?.contains("Synthetic reason") == true, "\(state): \(labels)")
        }
        for storage in [AgentStorage(state: .ok, reason: nil), nil] {
            let window = try hostWindow(AgentStorageBanner(storage: storage))
            XCTAssertEqual(HostedAccessibility.labels(in: window), [], "\(String(describing: storage))")
        }
    }

    func testNewChatRequestOpensAnUnsentDraftInTheChosenProfile() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList())
        let draft = "  Review this from Shortcuts.\n  "
        fixture.requestedNewChat = NewChatRequest(profileName: "fixture-work", initialDraft: draft)

        let loaded = await awaitCondition { self.composerDraftText(in: window) == draft }
        XCTAssertTrue(loaded, "The composer must show the exact unsent Shortcut text")
        let profile = await awaitElement(in: window) {
            $0.accessibilityLabel == "Choose profile" && $0.accessibilityValue == "Research Bot"
        }
        XCTAssertNotNil(profile, "The composer must show the selected profile")
        let paths = UITestFixtureURLProtocol.answeredPaths.withLock { $0 }
        XCTAssertFalse(paths.contains("/api/session/new"))
        XCTAssertFalse(paths.contains("/api/chat/start"))
        attachHostedScreenshot(window, name: "shortcut-draft-unsent")
    }

    /// A New Chat whose session fails to start says so in an error notice above the composer, and Send starts it
    /// again with the restored prompt (TAL-1543).
    func testNewChatReportsAFailedStartInANoticeAndSendRetries() async throws {
        let fixture = try FixtureApp(["--ui-test-refuse-first-session-creation"], for: self)
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window, label: "New Chat"))
        func count(_ path: String) -> Int { UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == path }.count } }
        XCTAssertEqual(count("/api/session/new"), 0)
        try await sendFromComposer("Synthetic first prompt", in: window)

        let notice = await awaitElement(in: window) { $0.accessibilityValue == "Error" }
        XCTAssertNotNil(notice, "The failed start shows as an error notice")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Retry"))
        let restored = await awaitCondition { self.composerDraftText(in: window) == "Synthetic first prompt" }
        XCTAssertTrue(restored)
        let send = try await requireElement(in: window, label: "Send")
        XCTAssertFalse(send.accessibilityTraits.contains(.notEnabled), "Send retries a refused start")
        try await activateSend(in: window)
        let sent = await awaitCondition { count("/api/chat/start") == 1 }
        XCTAssertTrue(sent, "Send did not start the chat")
        XCTAssertEqual(count("/api/session/new"), 2)
    }

    func testUnconfirmedCreationDoesNotOfferNonIdempotentRetry() async throws {
        let fixture = try FixtureApp(["--ui-test-fail-first-session-creation"], for: self)
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window, label: "New Chat"))
        XCTAssertEqual(UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == "/api/session/new" }.count }, 0)
        try await sendFromComposer("Synthetic first prompt", in: window)
        let notice = await awaitElement(in: window) { $0.accessibilityLabel?.contains("Check Chats") == true }
        XCTAssertEqual(notice?.accessibilityValue, "Error", "The creation result must have reached its error notice")
        let restored = await awaitCondition { self.composerDraftText(in: window) == "Synthetic first prompt" }
        XCTAssertTrue(restored)
        let send = try await requireElement(in: window, label: "Send")
        XCTAssertTrue(send.accessibilityTraits.contains(.notEnabled), "A lost creation result cannot safely create another session")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Retry"))
    }

    func testFirstSendConsumesDraftAndShowsOneRowWhileCreationIsHeld() async throws {
        try await assertFirstSendDuringCreation(withImportedFile: false)
    }

    /// TAL-1045: a chat New Chat started in Safe Mode takes on the server's created session: its header leads with the
    /// frozen mode, and its attached owner takes the first message.
    func testANewSafeModeChatShowsItsServerModeAndTakesInput() async throws {
        let fixture = try FixtureApp([], for: self)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let created = try decoder.decode(SessionResponse.self, from: Data(try executionModesFixture("created").utf8))
        let detail = try XCTUnwrap(created.session)
        let window = try hostWindow(NavigationStack {
            ChatView(
                session: SessionSummary(title: "New Chat"),
                server: UITestFixtureEnvironment.serverURL,
                onAPIError: { _ in },
                loadsInitialMessages: false,
                draftStore: fixture.environment.draftStore,
                startSession: { .started(SessionSummary(from: detail), detail: detail) }
            )
        }.environment(\.scenePhase, .active).modelContainer(fixture.cache))

        try await sendFromComposer("Safe mode first prompt", in: window)
        let header = await awaitElement(in: window) { ($0.accessibilityLabel ?? "").contains("Safe Mode") }
        XCTAssertNotNil(header, "The header shows the mode the server froze")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "This session is read-only."), "The attached owner takes input")
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "safe-mode-new-chat-phone")
    }

    func testFirstSendKeepsImportedFilesDurableUntilTheServerAccepts() async throws {
        try await assertFirstSendDuringCreation(withImportedFile: true, editsDuringHydration: true)
    }

    func testFirstSendWaitsForEveryImportedFileBeforePosting() async throws {
        try await assertFirstSendDuringCreation(withImportedFile: true, partialImportFailure: true)
    }

    func testPendingSlashCommandWaitsForCreationBeforeStartingChat() async throws {
        try await assertFirstSendDuringCreation(withImportedFile: false, pendingSlash: true)
    }

    private func assertFirstSendDuringCreation(withImportedFile: Bool, partialImportFailure: Bool = false,
                                              pendingSlash: Bool = false, editsDuringHydration: Bool = false) async throws {
        let submittedDraft = pendingSlash ? "/queue hello" : "First pending prompt"
        let message = pendingSlash ? "hello" : submittedDraft
        var scenario = withImportedFile || pendingSlash ? ["--ui-test-hold-chat-start"] : []
        if partialImportFailure { scenario.append("--ui-test-fail-first-upload") }
        let fixture = try FixtureApp(scenario, for: self)
        let session = try await fixture.session()
        let heldPersistence = editsDuringHydration ? BlockingChatDraftPersistence(initialDrafts: [:]) : nil
        let draftStore = heldPersistence.map { ChatDraftStore(persistence: $0) } ?? fixture.environment.draftStore
        if let heldPersistence { addTeardownBlock { await heldPersistence.releaseLoad() } }
        let filenames = partialImportFailure ? ["first-fails.txt", "later-succeeds.txt"] : (withImportedFile ? ["intent.txt"] : [])
        var creation: CheckedContinuation<ChatSessionStartResult, Never>?
        var creationCount = 0
        let window = try hostWindow(NavigationStack {
            ChatView(
                session: SessionSummary(title: "New Chat"),
                server: UITestFixtureEnvironment.serverURL,
                onAPIError: { _ in },
                initialAttachments: filenames.map {
                    SharedAttachmentImport(filename: $0, typeIdentifier: "public.plain-text", data: Data("Synthetic file".utf8))
                },
                loadsInitialMessages: false,
                draftStore: draftStore,
                startSession: {
                    creationCount += 1
                    return await withCheckedContinuation { creation = $0 }
                }
            )
        }.environment(\.scenePhase, .active).modelContainer(fixture.cache))
        defer { creation?.resume(returning: .failed("Test ended")) }
        XCTAssertNil(creation, "Appearance must not create a session")
        XCTAssertEqual(creationCount, 0)
        if let heldPersistence { await heldPersistence.waitUntilLoadStarts() }
        try await typeIntoComposer(submittedDraft, in: window)
        if let heldPersistence { await heldPersistence.releaseLoad() }
        if withImportedFile {
            let staged = await awaitCondition {
                filenames.allSatisfy {
                    HostedAccessibility.element(in: window, label: "Remove attachment \($0)") != nil
                } && HostedAccessibility.element(in: window, label: "Send")?.accessibilityTraits.contains(.notEnabled) == false
            }
            XCTAssertTrue(staged, "Initial imports must finish local staging before the first send")
            let draft = await draftStore.draft(for: .newChat(server: UITestFixtureEnvironment.serverURL))
            XCTAssertEqual(draft?.attachments.count, filenames.count, "Every initial import must be durable before sending")
            XCTAssertTrue(draft?.attachments.allSatisfy { $0.file != nil } == true)
            XCTAssertEqual(creationCount, 0, "Local staging must not create a session")
            XCTAssertEqual(UITestFixtureURLProtocol.initialUploadAttemptCount, 0, "Uploads must wait for session creation")
        }
        let send = try await requireElement(in: window, label: "Send")
        XCTAssertFalse(send.accessibilityTraits.contains(.notEnabled), "Send must accept local intent during creation")
        try await activateSend(in: window)
        let started = await awaitCondition { creation != nil }
        XCTAssertTrue(started)
        if withImportedFile {
            window.endEditing(true)
            _ = try await requireElement(in: window, label: "Message")
        }
        let consumed = await awaitCondition { self.composerDraftText(in: window) == "" }
        XCTAssertTrue(consumed, "The submitted draft must clear while creation is held")
        attachHostedScreenshot(window, name: "first-send-pending-phone")
        XCTAssertEqual(HostedAccessibility.elements(in: window).filter { $0.accessibilityLabel == message }.count, 1)
        if pendingSlash {
            let heldDraft = await draftStore.draft(for: .newChat(server: UITestFixtureEnvironment.serverURL))
            XCTAssertEqual(heldDraft?.text, submittedDraft, "A pending slash send must keep its raw draft until acceptance")
            guard heldDraft?.text == submittedDraft else { return }
            try await typeIntoComposer("Newer draft", in: window)
        }
        XCTAssertEqual(creationCount, 1)
        creation?.resume(returning: .started(session))
        creation = nil
        if partialImportFailure {
            let settled = await awaitCondition {
                UITestFixtureHold.shared.pendingCount > 0 || self.composerDraftText(in: window) == "First pending prompt"
            }
            XCTAssertTrue(settled)
            XCTAssertEqual(UITestFixtureHold.shared.pendingCount, 0, "A failed import followed by a success must not post a partial first message")
            guard UITestFixtureHold.shared.pendingCount == 0 else {
                fixture.releaseHeldLoads()
                return
            }
            XCTAssertEqual(UITestFixtureURLProtocol.initialUploadAttemptCount, 2)
            let restored = await awaitCondition { self.composerDraftText(in: window) == "First pending prompt" }
            XCTAssertTrue(restored)
            attachHostedScreenshot(window, name: "mixed-import-blocked-phone")
            // TAL-1543: the failed import retries from its own row, then Send posts on the created session.
            let retryUpload = try await requireElement(in: window) { $0.accessibilityLabel?.hasPrefix("Retry upload first-fails.txt") == true }
            HostedAccessibility.activate(retryUpload)
            let retried = await awaitCondition { UITestFixtureURLProtocol.initialUploadAttemptCount == 3 }
            XCTAssertTrue(retried, "Retry must upload the retained failed initial file")
            guard retried else { return }
            try await activateSend(in: window)
            XCTAssertEqual(creationCount, 1, "Retrying imports must reuse the created session")
            XCTAssertEqual(UITestFixtureURLProtocol.initialUploadAttemptCount, 3, "Only the failed import should retry")
        }
        if withImportedFile || pendingSlash {
            let posted = await awaitCondition { UITestFixtureHold.shared.pendingCount > 0 }
            XCTAssertTrue(posted)
            let held = await draftStore.draft(for: .session(server: UITestFixtureEnvironment.serverURL, session: session))
            XCTAssertEqual(held?.text, pendingSlash ? "Newer draft\n\n\(submittedDraft)" : submittedDraft)
            XCTAssertEqual(held?.attachments.count, filenames.count, "The submitted files must remain durable until startChat answers")
            if withImportedFile { XCTAssertNotNil(held?.attachments.first?.file) }
            if pendingSlash {
                let request = try XCTUnwrap(UITestFixtureHold.shared.pendingRequests.last)
                let body = try apiTestJSONBody(from: request)
                XCTAssertEqual(body["message"] as? String, message)
                XCTAssertEqual(body["session_id"] as? String ?? body["sessionId"] as? String, session.sessionId)
                XCTAssertEqual(creationCount, 1)
            }
            if partialImportFailure {
                let request = try XCTUnwrap(UITestFixtureHold.shared.pendingRequests.last)
                let body = try apiTestJSONBody(from: request)
                XCTAssertEqual((body["attachments"] as? [[String: Any]])?.count, 2)
                XCTAssertEqual(Set((body["attachments"] as? [[String: Any]] ?? []).compactMap { $0["name"] as? String }), Set(filenames))
            }
            fixture.releaseHeldLoads()
        }
        _ = try await requireElement(in: window, label: "Select model")
        if pendingSlash {
            let accepted = await awaitCondition {
                HostedAccessibility.element(in: window, label: "Send")?.accessibilityTraits.contains(.notEnabled) == false
            }
            XCTAssertTrue(accepted)
            let draft = await draftStore.draft(for: .session(server: UITestFixtureEnvironment.serverURL, session: session))
            XCTAssertEqual(draft?.text, "Newer draft", "Acceptance must consume only the original slash draft")
            XCTAssertEqual(composerDraftText(in: window), "Newer draft")
        }
    }

    func testFailedFirstSendPreservesNewTypingAndRetriesCreation() async throws {
        try await assertFailedFirstSend(submittedDraft: "Submitted prompt", message: "Submitted prompt")
    }

    func testPendingSlashCommandSurvivesFailedSessionStartup() async throws {
        try await assertFailedFirstSend(submittedDraft: "/queue hello", message: "hello")
    }

    private func assertFailedFirstSend(submittedDraft: String, message: String) async throws {
        let fixture = try FixtureApp(for: self)
        let session = try await fixture.session()
        var creation: CheckedContinuation<ChatSessionStartResult, Never>?
        var creationCount = 0
        let window = try hostWindow(ChatView(
            session: SessionSummary(title: "New Chat"),
            server: UITestFixtureEnvironment.serverURL,
            onAPIError: { _ in },
            loadsInitialMessages: false,
            draftStore: fixture.environment.draftStore,
            startSession: {
                creationCount += 1
                return await withCheckedContinuation { creation = $0 }
            }
        ).environment(\.scenePhase, .active).modelContainer(fixture.cache))
        defer { creation?.resume(returning: .failed("Test ended")) }
        XCTAssertNil(creation, "Appearance must not create a session")
        try await sendFromComposer(submittedDraft, in: window)
        let started = await awaitCondition { creation != nil }
        XCTAssertTrue(started)
        let consumed = await awaitCondition { self.composerDraftText(in: window) == "" }
        XCTAssertTrue(consumed)
        let durableDraft = await fixture.environment.draftStore.draft(for: .newChat(server: UITestFixtureEnvironment.serverURL))
        XCTAssertEqual(durableDraft?.text, submittedDraft, "A pending send must stay durable until acceptance")
        guard durableDraft?.text == submittedDraft else { return }
        let pending = await awaitElement(in: window, label: message)
        XCTAssertNotNil(pending)
        // TAL-1543: the floating run status chip says the chat is starting; the controls stay under the composer.
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Starting chat…"), "Nothing replaces the controls under the composer")
        let starting = await awaitElement(in: window) { ($0.accessibilityLabel ?? "").hasSuffix("is starting a response") }
        XCTAssertNotNil(starting, "The run status chip shows the start")
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Select model"))
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "session-starting-phone")
        try await typeIntoComposer("Newer draft", in: window)
        let heldDraft = await fixture.environment.draftStore.draft(for: .newChat(server: UITestFixtureEnvironment.serverURL))
        XCTAssertEqual(heldDraft?.text, "Newer draft\n\n\(submittedDraft)", "Both drafts must stay durable while creation is unresolved")
        creation?.resume(returning: .failed("Synthetic refusal"))
        creation = nil
        let notice = await awaitElement(in: window, label: "Synthetic refusal")
        XCTAssertEqual(notice?.accessibilityValue, "Error", "The refusal shows as an error notice above the composer")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Retry"), "Send retries; the composer has no Retry strip")
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "session-start-failed-phone")
        let restored = await awaitCondition { self.composerDraftText(in: window) == "Newer draft\n\n\(submittedDraft)" }
        XCTAssertTrue(restored)
        let send = try await requireElement(in: window, label: "Send")
        XCTAssertFalse(send.accessibilityTraits.contains(.notEnabled), "A retryable refusal leaves Send enabled")
        try await activateSend(in: window)
        let retried = await awaitCondition { creation != nil }
        XCTAssertTrue(retried)
        let sendUnavailable = await awaitCondition {
            HostedAccessibility.element(in: window, label: "Send")?.accessibilityTraits.contains(.notEnabled) != false
        }
        XCTAssertTrue(sendUnavailable, "Send becomes unavailable after consuming the restored draft")
        XCTAssertEqual(creationCount, 2, "Retrying Send starts one replacement creation")
        creation?.resume(returning: .started(session))
        creation = nil
        let sent = await awaitCondition {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == "/api/chat/start" }.count } == 1
        }
        XCTAssertTrue(sent, "Send retries creation and sends the restored draft")
        XCTAssertEqual(composerDraftText(in: window), "")
    }

    /// A slash command that runs rather than sends keeps its draft when the start fails, and Send retries the start.
    func testRefusedStartLetsSendRetryANonMessageSlashCommand() async throws {
        let fixture = try FixtureApp(for: self)
        let session = try await fixture.session()
        var creationCount = 0
        let window = try hostWindow(ChatView(
            session: SessionSummary(title: "New Chat"),
            server: UITestFixtureEnvironment.serverURL,
            onAPIError: { _ in },
            loadsInitialMessages: false,
            draftStore: fixture.environment.draftStore,
            startSession: {
                creationCount += 1
                return creationCount == 1 ? .failed("Synthetic refusal") : .started(session)
            }
        ).environment(\.scenePhase, .active).modelContainer(fixture.cache))
        try await sendFromComposer("/model fixture-model", in: window)
        let notice = await awaitElement(in: window, label: "Synthetic refusal")
        XCTAssertEqual(notice?.accessibilityValue, "Error")
        XCTAssertEqual(composerDraftText(in: window), "/model fixture-model")
        let send = try await requireElement(in: window, label: "Send")
        XCTAssertFalse(send.accessibilityTraits.contains(.notEnabled), "Send retries the refused start for a slash command")
        try await activateSend(in: window)
        let retried = await awaitCondition { creationCount == 2 }
        XCTAssertTrue(retried, "Send did not retry the start")
    }

    func testNonRetryableSessionStartRefusalKeepsSendDisabled() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(ChatView(
            session: SessionSummary(title: "New Chat"),
            server: UITestFixtureEnvironment.serverURL,
            onAPIError: { _ in },
            loadsInitialMessages: false,
            draftStore: fixture.environment.draftStore,
            startSession: { .failed("Synthetic permanent refusal", canRetry: false) }
        ).environment(\.scenePhase, .active).modelContainer(fixture.cache))
        try await sendFromComposer("Refused prompt", in: window)
        let notice = await awaitElement(in: window, label: "Synthetic permanent refusal")
        XCTAssertEqual(notice?.accessibilityValue, "Error")
        let restored = await awaitCondition { self.composerDraftText(in: window) == "Refused prompt" }
        XCTAssertTrue(restored)
        let send = try await requireElement(in: window, label: "Send")
        XCTAssertTrue(send.accessibilityTraits.contains(.notEnabled), "A refusal that cannot be retried keeps Send disabled")
    }

    func testLeavingAnUncreatedChatFencesLateAdoptionAndDraftMigration() async throws {
        let fixture = try FixtureApp(for: self)
        let session = try await fixture.session()
        var creation: CheckedContinuation<ChatSessionStartResult, Never>?
        var creationReturned = false
        var didDisappear = false
        let window = try hostWindow(ChatView(
            session: SessionSummary(title: "New Chat"),
            server: UITestFixtureEnvironment.serverURL,
            onAPIError: { _ in },
            initialDraft: "Abandoned prompt",
            loadsInitialMessages: false,
            draftStore: fixture.environment.draftStore,
            startSession: {
                let result = await withCheckedContinuation { creation = $0 }
                XCTAssertTrue(Task.isCancelled, "Leaving the view must cancel its creation owner")
                creationReturned = true
                return result
            }
        ).environment(\.scenePhase, .active).modelContainer(fixture.cache)
            .onDisappear { didDisappear = true })
        defer { creation?.resume(returning: .failed("Test ended")) }
        XCTAssertNil(creation)
        try await activateSend(in: window)
        let started = await awaitCondition { creation != nil }
        XCTAssertTrue(started)
        window.rootViewController = UIHostingController(rootView: Color.clear)
        // Hosting-controller replacement can defer SwiftUI's disappearance transaction.
        let disappeared = await awaitCondition { didDisappear }
        XCTAssertTrue(disappeared)
        guard disappeared else { return }
        let newKey = ChatDraftKey.newChat(server: UITestFixtureEnvironment.serverURL)
        fixture.environment.draftStore.setDraft("Replacement draft", for: newKey)
        creation?.resume(returning: .started(session))
        creation = nil
        let returned = await awaitCondition { creationReturned }
        XCTAssertTrue(returned)
        let migrated = await fixture.environment.draftStore.draft(for: .session(server: UITestFixtureEnvironment.serverURL, session: session))
        let current = await fixture.environment.draftStore.draft(for: newKey)
        XCTAssertNil(migrated, "A closed chat must not adopt a late session or move another chat's draft")
        XCTAssertEqual(current?.text, "Replacement draft")
    }

    func testAcceptedSendAfterLeavingConsumesItsOwnedDraft() async throws {
        try await checkAcceptedSendAfterLeaving()
    }

    func testAcceptedSendAfterLeavingKeepsNewerTyping() async throws {
        try await checkAcceptedSendAfterLeaving(newerTyping: "Newer typing")
    }

    func testAcceptedSendAfterLeavingKeepsAReplacementDraft() async throws {
        try await checkAcceptedSendAfterLeaving(replacementDraft: "Replacement draft")
    }

    func testAcceptedSendAfterLeavingConsumesADraftMovedToNewChat() async throws {
        try await checkAcceptedSendAfterLeaving(movesDraft: true)
    }

    private func checkAcceptedSendAfterLeaving(newerTyping: String? = nil, replacementDraft: String? = nil, movesDraft: Bool = false) async throws {
        let fixture = try FixtureApp(["--ui-test-hold-chat-start"], for: self)
        let session = try await fixture.session()
        let server = UITestFixtureEnvironment.serverURL
        let (defaultsName, defaults) = EphemeralDefaults.make("TAL1080.LateAcceptance")
        defer { defaults.removePersistentDomain(forName: defaultsName) }
        let stream = SpySSEStreamingClient()
        let viewModel = ChatViewModel(
            session: session, server: server, client: fixture.client,
            streamClient: stream, approvalStreamClient: SpySSEStreamingClient(),
            clarifyStreamClient: SpySSEStreamingClient(), liveActivityManager: SpyChatLiveActivityManager(),
            listenAudioSession: SpyListenAudioSession(), userDefaults: defaults
        )
        var accepted = false
        let window = try hostWindow(NavigationStack {
            ChatView(
                session: session, server: server, onAPIError: { _ in },
                loadsInitialMessages: false, draftStore: fixture.environment.draftStore,
                viewModel: viewModel, onConversationStarted: { accepted = true }
            )
        }.environment(\.scenePhase, .active).modelContainer(fixture.cache))
        try await sendFromComposer("Submitted prompt", in: window)
        let posted = await awaitCondition { UITestFixtureHold.shared.pendingCount > 0 }
        XCTAssertTrue(posted)
        if let newerTyping { try await typeIntoComposer(newerTyping, in: window) }
        window.rootViewController = UIHostingController(rootView: Color.clear)
        // Deliver the same navigation cleanup explicitly before releasing the transport;
        // UIKit may defer the hosting controller's disappearance transaction.
        viewModel.suspendStreamForNavigation()
        let sessionKey = ChatDraftKey.session(server: server, session: session)
        let key = movesDraft ? ChatDraftKey.newChat(server: server) : sessionKey
        if movesDraft { fixture.environment.draftStore.moveDraft(from: sessionKey, to: key) }
        if let replacementDraft { fixture.environment.draftStore.setDraft(replacementDraft, for: key) }
        fixture.releaseHeldLoads()
        let finished = await awaitCondition { !viewModel.isStartingChat }
        XCTAssertTrue(finished)
        let draft = await fixture.environment.draftStore.draft(for: key)
        XCTAssertTrue(accepted, "The server-accepted send must settle even after its view leaves")
        XCTAssertEqual(draft?.text ?? "", replacementDraft ?? newerTyping ?? "", "An accepted prompt must not return as an unsent draft or clear newer input")
        XCTAssertNil(viewModel.activeStreamID)
        XCTAssertTrue(stream.startedURLs.isEmpty)
    }
}


/// The regular-width split view at the iPhone Duo inner display's sizes and at iPad landscape (TAL-1453): the sidebar
/// leaves the chat at least 320 pt, and Files hides the sidebar when that is what puts the browser beside the chat.
@MainActor
final class RegularSplitHostedTests: XCTestCase {
    @MainActor private struct Split {
        let fixture: FixtureApp
        let window: UIWindow
        let controller: UISplitViewController

        var showsSidebar: Bool { controller.displayMode == .oneBesideSecondary }
        var detailWidth: CGFloat { controller.view.bounds.width - controller.primaryColumnWidth }
    }

    /// The fixture chat opened from the Chats sidebar in a regular-width window of `size`.
    private func openChat(size: CGSize, divisions: [CGRect]? = nil) async throws -> Split {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList().environment(\.chatDivisionFramesForTesting, divisions), size: size) {
            $0.horizontalSizeClass = .regular
            $0.verticalSizeClass = .regular
        }
        try await openSidebar(in: window)
        let row = try await requireElement(in: window, "Missing deterministic session fixture") {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
        }
        HostedAccessibility.activate(row)
        _ = try await requireElement(in: window, "The chat never opened beside the list", where: FixtureApp.isLoadedTranscriptRow)
        let controller = try XCTUnwrap(HostedAccessibility.splitViewController(under: window.rootViewController))
        let split = Split(fixture: fixture, window: window, controller: controller)
        _ = try await requireElement(in: window, label: "Send", "The chat's composer never mounted")
        // Settled means unchanged for awaitQuiet's window, never for a count of polls: each poll walks the window's
        // accessibility tree, which a loaded runner can take a second over, and the column and composer then had to
        // hold still through six slow polls inside the 10 s ceiling (TAL-2805).
        let names = ["primary column", "secondary column", "Send"]
        var last: [CGRect] = []
        var changes: [String] = []
        let settled = await awaitQuiet { () -> [CGRect] in
            let frames = [controller.viewController(for: .primary)?.view.frame ?? .null,
                          controller.viewController(for: .secondary)?.view.frame ?? .null,
                          HostedAccessibility.element(in: window, label: "Send")?.accessibilityFrame ?? .null]
            if !last.isEmpty, frames != last {
                let moved = names.indices.filter { frames[$0] != last[$0] }.map { "\(names[$0]) \(last[$0]) -> \(frames[$0])" }
                changes = Array((changes + [moved.joined(separator: ", ")]).suffix(4))
            }
            last = frames
            return frames
        }
        XCTAssertTrue(settled.map { !$0.contains(.null) } ?? false,
                      "The native column and composer did not finish their entry; last changes: \(changes)")
        XCTAssertEqual(split.showsSidebar, divisions?.isEmpty == false || (size.width >= 900 && size.width > size.height))
        return split
    }

    /// A layout update landing between a Sidebar press and the turn that moves the column keeps the press (TAL-1897).
    func testASidebarPressSurvivesALayoutUpdateThatLandsBeforeTheColumnMoves() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList(), size: HostedSize.padLandscape) {
            $0.horizontalSizeClass = .regular
            $0.verticalSizeClass = .regular
        }
        let available = await awaitCondition { HostedAccessibility.toolbarItem("Sidebar", in: window) != nil }
        XCTAssertTrue(available, "The window has no Sidebar action")
        let settledMode = await awaitQuiet {
            HostedAccessibility.splitViewController(under: window.rootViewController)?.displayMode
        }
        XCTAssertNotNil(settledMode.flatMap { $0 }, "The split view never settled before pressing Sidebar")
        // Sent directly, because `activate` runs the turn the press queues.
        let press = try XCTUnwrap(HostedAccessibility.toolbarItem("Sidebar", in: window))
        UIApplication.shared.sendAction(try XCTUnwrap(press.action), to: press.target, from: press, for: nil)
        window.frame.size.width -= 60
        window.layoutIfNeeded()
        let opened = await awaitCondition {
            HostedAccessibility.splitViewController(under: window.rootViewController)?.displayMode == .oneBesideSecondary
        }
        XCTAssertTrue(opened, "The layout update dropped the press")
    }

    func testKanbanLoadingStaysInTheBookPane() async throws {
        try await assertSectionStateStaysInTheFoldPane("Kanban", UITestFixtureEnvironment.panelLoadingArgument, "Loading Kanban", pose: "book")
    }

    func testKanbanLoadingStaysInTheTabletopPane() async throws {
        try await assertSectionStateStaysInTheFoldPane("Kanban", UITestFixtureEnvironment.panelLoadingArgument, "Loading Kanban", pose: "tabletop")
    }

    func testKanbanErrorStaysInTheBookPane() async throws {
        try await assertSectionStateStaysInTheFoldPane("Kanban", UITestFixtureEnvironment.panelUnavailableArgument, "The Kanban server is unavailable.", pose: "book")
    }

    func testKanbanErrorStaysInTheTabletopPane() async throws {
        try await assertSectionStateStaysInTheFoldPane("Kanban", UITestFixtureEnvironment.panelUnavailableArgument, "The Kanban server is unavailable.", pose: "tabletop")
    }

    func testInsightsLoadingStaysInTheBookPane() async throws {
        try await assertSectionStateStaysInTheFoldPane("Insights", UITestFixtureEnvironment.panelLoadingArgument, "Loading analytics…", pose: "book")
    }

    func testInsightsLoadingStaysInTheTabletopPane() async throws {
        try await assertSectionStateStaysInTheFoldPane("Insights", UITestFixtureEnvironment.panelLoadingArgument, "Loading analytics…", pose: "tabletop")
    }

    func testInsightsErrorStaysInTheBookPane() async throws {
        try await assertSectionStateStaysInTheFoldPane("Insights", UITestFixtureEnvironment.panelUnavailableArgument, "Could Not Load Analytics", pose: "book")
    }

    func testInsightsErrorStaysInTheTabletopPane() async throws {
        try await assertSectionStateStaysInTheFoldPane("Insights", UITestFixtureEnvironment.panelUnavailableArgument, "Could Not Load Analytics", pose: "tabletop")
    }

    private func assertSectionStateStaysInTheFoldPane(_ section: String, _ flag: String, _ label: String, pose: String) async throws {
        let size = HostedSize.duoInnerLandscape
        let fold = pose == "book" ? CGRect(x: 455, y: -100, width: 40, height: 2000) : CGRect(x: -100, y: 300, width: 2000, height: 40)
        let fixture = try FixtureApp([flag], for: self)
        let window = try hostWindow(fixture.sessionList()
            .environment(\.chatDivisionFramesForTesting, [fold]).ignoresSafeArea(), size: size) {
            $0.horizontalSizeClass = .regular
            $0.verticalSizeClass = .regular
        }
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window, label: section))
        // Insights opens on its Quotas tab; the analytics states live on Usage (TAL-1750).
        if section == "Insights" {
            HostedAccessibility.activate(try await requireElement(in: window, label: "Usage"))
        }
        // A native progress element may prepend its spoken state ("In progress, …").
        let state = try await requireElement(in: window, "Missing \(label)") {
            $0.accessibilityLabel == label || $0.accessibilityLabel?.hasSuffix(", \(label)") == true
        }
        let stateFrame = window.convert(state.accessibilityFrame, from: nil)
        if pose == "book" {
            XCTAssertGreaterThanOrEqual(stateFrame.minX, fold.maxX, "\(section) \(label) still crosses the book fold")
        } else {
            XCTAssertGreaterThanOrEqual(stateFrame.minY, fold.maxY, "\(section) \(label) still crosses the tabletop fold")
        }
        for control in HostedAccessibility.elements(in: window) where control.accessibilityTraits.contains(.button)
            && ["Try Again", "Open provider quota settings", "Refresh all provider quotas"].contains(control.accessibilityLabel ?? "") {
            let frame = window.convert(control.accessibilityFrame, from: nil)
            guard !frame.isEmpty else { continue }
            if pose == "book" { XCTAssertGreaterThanOrEqual(frame.minX, fold.maxX) }
            else { XCTAssertGreaterThanOrEqual(frame.minY, fold.maxY) }
        }
        attachHostedScreenshot(window, name: "\(section.lowercased())-\(flag.hasSuffix("loading") ? "loading" : "error")-\(pose)")
        window.isHidden = true
        window.rootViewController = nil
        fixture.releaseHeldLoads()
        settle()
    }

    /// Every element in the window, including the bar buttons and inspector each split-view column keeps out of the
    /// window's own element list.
    private func elements(in window: UIWindow) -> [NSObject] {
        var found: [NSObject] = []
        collectElements(window, into: &found)
        return found
    }

    private func element(_ label: String, in window: UIWindow, timeout: TimeInterval = 10) async -> NSObject? {
        await barButton(label, in: window, timeout: timeout)
    }

    /// Taps a bar button the way a finger does; its accessibility activation does nothing in a hosted window.
    private func press(_ element: NSObject) {
        HostedAccessibility.activate(element)
        settle()
    }

    /// Both an object's accessibility children and its subviews: a column's element list leaves out its bar buttons.
    private func collectElements(_ object: NSObject, into found: inout [NSObject]) {
        if object.isAccessibilityElement { found.append(object) }
        (object.accessibilityElements as? [NSObject])?.forEach { collectElements($0, into: &found) }
        (object as? UIView)?.subviews.forEach { collectElements($0, into: &found) }
    }

    private func barButton(
        _ label: String,
        in window: UIWindow,
        timeout: TimeInterval = 10,
        where match: @escaping (CGRect) -> Bool = { _ in true }
    ) async -> NSObject? {
        var found: NSObject?
        _ = await awaitCondition(timeout: timeout) {
            found = self.elements(in: window).first { $0.accessibilityLabel == label && match($0.accessibilityFrame) }
            return found != nil
        }
        return found
    }

    private func filesButton(in window: UIWindow) async throws -> NSObject {
        // The open inspector's "Files" title matches too.
        var found: NSObject?
        _ = await awaitCondition {
            found = self.elements(in: window).first {
                $0.accessibilityLabel == "Files" && $0 is UIControl && window.bounds.contains($0.accessibilityFrame)
            }
            return found != nil
        }
        return try XCTUnwrap(found ?? HostedAccessibility.toolbarAction("Files", in: window), "The chat has no Files button")
    }

    private func frame(_ element: NSObject?) -> CGRect { element?.accessibilityFrame ?? .null }

    private func filesInspector(in window: UIWindow) -> FilesInspectorContent.NavigationController? {
        guard #available(iOS 26, *),
              let controller = window.rootViewController?.firstDescendant(ofType: FilesInspectorContent.NavigationController.self),
              controller.view.window != nil, controller.splitViewController?.isShowing(.inspector) == true else { return nil }
        return controller
    }

    private func browserFrame(in window: UIWindow) async -> CGRect {
        let shown = await awaitCondition { self.filesInspector(in: window) != nil }
        guard shown, let controller = filesInspector(in: window) else { return .null }
        return controller.view.convert(controller.view.bounds, to: nil)
    }

    func testDuoInnerPortraitUsesAFullWidthChatAndOverlaySidebar() async throws {
        let split = try await openChat(size: HostedSize.duoInner)
        XCTAssertFalse(split.showsSidebar)
        let send = try await requireElement(in: split.window, label: "Send")
        let frame = split.window.convert(send.accessibilityFrame, from: nil)
        XCTAssertLessThanOrEqual(frame.maxX, HostedSize.duoInner.width)
        try await openSidebar(in: split.window)
        XCTAssertFalse(split.showsSidebar, "Opening the overlay must not admit a native column")
        _ = try await requireElement(in: split.window, label: "Close navigation")
        attachHostedScreenshot(split.window, name: "duo-inner-portrait-overlay")
    }

    func testBookFoldAlignsTheSharedSidebarToTheDivision() async throws {
        let split = try await openChat(size: HostedSize.duoInnerLandscape,
            divisions: [CGRect(x: 470, y: -100, width: 10, height: 2000)])
        XCTAssertEqual(split.controller.primaryColumnWidth, 480, accuracy: 1,
            "The native boundary includes the hinge gap so the detail begins in the right pane")
        let panel = try XCTUnwrap(split.controller.viewController(for: .primary)?.view.firstView(ofType: UICollectionView.self))
        XCTAssertLessThanOrEqual(panel.convert(panel.bounds, to: split.window).maxX, 470 + 1,
            "The visible sidebar content must end before the book division")
        let send = try await requireElement(in: split.window, label: "Send")
        XCTAssertGreaterThanOrEqual(split.window.convert(send.accessibilityFrame, from: nil).minX, 480)
        attachHostedScreenshot(split.window, name: "book-shared-sidebar")
    }

    func testDuoInnerLandscapeHidesTheSidebarToShowFilesBesideTheChat() async throws {
        let split = try await openChat(size: HostedSize.duoInnerLandscape)
        XCTAssertEqual(split.controller.primaryColumnWidth, 380, accuracy: 1)

        press(try await filesButton(in: split.window))
        let hidden = await awaitCondition { !split.showsSidebar }
        XCTAssertTrue(hidden, "Files did not hide the sidebar column")
        let browser = await browserFrame(in: split.window)
        let transcript = frame(await awaitElement(in: split.window, where: FixtureApp.isLoadedTranscriptRow))
        XCTAssertFalse(browser.isEmpty, "The file browser has no frame")
        XCTAssertFalse(transcript.isEmpty, "Files covered the chat instead of opening beside it")
        XCTAssertLessThanOrEqual(transcript.maxX, browser.minX + 1, "The file browser overlaps the chat")
        let drawer = await barButton("Sidebar", in: split.window) { split.window.bounds.contains($0) }
        XCTAssertNotNil(drawer, "The chat lost the drawer button with the sidebar hidden")
        attachHostedScreenshot(split.window, name: "duo-inner-landscape-files")

        press(try await filesButton(in: split.window))
        let restored = await awaitCondition { split.showsSidebar }
        XCTAssertTrue(restored, "Closing Files did not bring the sidebar back")
        XCTAssertEqual(split.controller.primaryColumnWidth, 380, accuracy: 1)
        let row = await awaitElement(in: split.window) {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true && $0.accessibilityFrame.maxX <= 381
        }
        XCTAssertNotNil(row, "The restored sidebar shows no chats")
        // Beside a vertical bar the drawer button joins it instead (TAL-1528).
        let restoredDrawer = await barButton("Sidebar", in: split.window) {
            split.window.bounds.contains($0)
        }
        XCTAssertNotNil(restoredDrawer, "The restored split lost the drawer button")
    }

    func testDuoInnerPortraitPushesFiles() async throws {
        let split = try await openChat(size: HostedSize.duoInner)
        press(try await filesButton(in: split.window))
        let browser = await element("Search files", in: split.window)
        XCTAssertNotNil(browser, "Files did not open")
        let covered = await awaitNoElement(in: split.window, where: FixtureApp.isLoadedTranscriptRow)
        XCTAssertTrue(covered, "Files did not push over the chat")
        XCTAssertFalse(split.showsSidebar, "Portrait never tiles the sidebar")
    }

    func testPadLandscapeShowsFilesBesideTheChatWithTheSidebar() async throws {
        let split = try await openChat(size: HostedSize.padLandscape)
        XCTAssertEqual(split.controller.primaryColumnWidth, 380, accuracy: 1)

        press(try await filesButton(in: split.window))
        let browser = await browserFrame(in: split.window)
        let transcript = frame(await awaitElement(in: split.window, where: FixtureApp.isLoadedTranscriptRow))
        XCTAssertFalse(transcript.isEmpty, "Files covered the chat instead of opening beside it")
        XCTAssertLessThanOrEqual(transcript.maxX, browser.minX + 1, "The file browser overlaps the chat")
        XCTAssertTrue(split.showsSidebar, "Files hid the sidebar where the chat already had room")
        XCTAssertEqual(split.controller.primaryColumnWidth, 380, accuracy: 1)

        press(try await filesButton(in: split.window))
        let closed = await awaitCondition { self.filesInspector(in: split.window) == nil }
        XCTAssertTrue(closed, "Files did not close")
    }
}

/// TAL-1458: the companion page, the file the agent is working on, beside the chat where iOS 27.1's arrangement can
/// split: iPhone Duo inner display and iPad in landscape. Elsewhere only the chat shows.
extension RegularSplitHostedTests {
    func testDroppingASidebarChatOpensItsTranscriptBesideThePrimary() async throws {
        try requireArrangement()
        let split = try await openChat(size: HostedSize.padLandscape)
        let window = split.window
        try await typeIntoComposer("Primary draft", in: window)
        window.endEditing(true)

        // The first split: the dragged chat shows beside the primary while the finger is still down.
        func transcriptLoads() -> Int {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == "/api/session" }.count }
        }
        let drag = try await liftSidebarChat("Fixture Session 01", in: window)
        XCTAssertEqual(drag.hover(at: conversationPoint(in: window)), .copy, "A chat drag needs a drop destination over the conversation")
        let previewed = await awaitCondition {
            self.secondaryReplyShows("Fixture Session 01", in: window) && self.composerCount(in: window) == 2
        }
        XCTAssertTrue(previewed, "The dragged chat must appear beside the primary before the drop")
        guard previewed else { return drag.cancel() }
        attachHostedScreenshot(window, name: "drag-first-split-before-drop")
        let settledLoads = await awaitQuiet(transcriptLoads)
        let shownLoads = try XCTUnwrap(settledLoads, "The shown chat's transcript must settle")
        let secondaryComposer = try await requireElement(in: window) {
            $0.accessibilityLabel == "Message" && $0.accessibilityFrame.midX > window.bounds.midX
        }
        let inside = CGPoint(x: secondaryComposer.accessibilityFrame.midX, y: secondaryComposer.accessibilityFrame.midY)
        XCTAssertEqual(drag.hover(at: inside), .copy, "The shown chat's own composer must not take the chat drag (\(drag.targetDescription))")
        let hoverLoads = await awaitQuiet(transcriptLoads)
        XCTAssertEqual(hoverLoads, shownLoads, "Hovering inside the shown chat must not load it again")
        XCTAssertTrue(secondaryReplyShows("Fixture Session 01", in: window))
        drag.drop()
        _ = try await requireSplitAction("Make Primary", in: window)
        let committedLoads = await awaitQuiet(transcriptLoads)
        XCTAssertEqual(committedLoads, shownLoads, "The drop must keep the shown chat instead of loading it again")
        XCTAssertEqual(composerCount(in: window), 2)
        XCTAssertEqual(splitComposers(in: window).first?.text, "Primary draft")
    }

    /// A replacement starts in the drawer over the split. Leaving shows the original secondary again with its draft.
    func testDraggingASidebarChatOverASplitReplacesTheSecondaryOnlyOnDrop() async throws {
        try requireArrangement()
        let split = try await openChat(size: HostedSize.padLandscape)
        let window = split.window
        try await typeIntoComposer("Primary draft", in: window)
        try await openSecondChat(in: window)
        _ = try await requireSplitAction("Make Primary", in: window)
        try await typeIntoComposer("Secondary draft", in: window,
            region: window.bounds.divided(atDistance: window.bounds.width / 2, from: .maxXEdge).slice)
        window.endEditing(true)
        try openDrawerOverTheSplit(in: window)
        var drag = try await liftSidebarChat("Fixture Session 02", in: window)
        XCTAssertEqual(drag.hover(at: conversationPoint(in: window)), .copy)
        let replaced = await awaitCondition {
            self.secondaryReplyShows("Fixture Session 02", in: window) && !self.secondaryReplyShows("Fixture Session 01", in: window)
        }
        XCTAssertTrue(replaced, "Hovering a split must show the dragged chat in the secondary pane before the drop")
        attachHostedScreenshot(window, name: "drag-replacement-before-drop")
        drag.cancel()
        let restored = await awaitCondition {
            self.secondaryReplyShows("Fixture Session 01", in: window)
                && self.splitComposers(in: window).map(\.text) == ["Primary draft", "Secondary draft"]
        }
        XCTAssertTrue(restored, "A cancelled drag must restore the open secondary chat and its draft")
        // Capture the settled restore, not the composer's fade from its shell to the restored draft.
        let restoredLayout = await awaitQuiet { self.splitComposers(in: window).map { $0.convert($0.bounds, to: window) } }
        XCTAssertNotNil(restoredLayout, "The restored composers must settle before capture")
        settle(window: window)
        attachHostedScreenshot(window, name: "drag-cancelled-restores-secondary")

        try openDrawerOverTheSplit(in: window)
        drag = try await liftSidebarChat("Fixture Session 02", in: window)
        XCTAssertEqual(drag.hover(at: conversationPoint(in: window)), .copy)
        let shown = await awaitCondition { self.secondaryReplyShows("Fixture Session 02", in: window) }
        XCTAssertTrue(shown, "The replacement must show before the drop")
        drag.drop()
        let committed = await awaitQuiet {
            self.secondaryReplyShows("Fixture Session 02", in: window) && self.composerCount(in: window) == 2
        }
        XCTAssertEqual(committed, true, "The dropped chat must stay open beside the primary")
        XCTAssertEqual(splitComposers(in: window).first?.text, "Primary draft")
    }

    private func conversationPoint(in window: UIWindow) -> CGPoint {
        CGPoint(x: window.bounds.width * 0.7, y: window.bounds.height * 0.3)
    }

    // Over two chats the native Sidebar item opens the drawer, as `testSidebarOverTwoChatsStillShowsItsRows` does.
    private func openDrawerOverTheSplit(in window: UIWindow) throws {
        let sidebar = try XCTUnwrap(HostedAccessibility.toolbarItem("Sidebar", in: window), "Two chats keep the native Sidebar item")
        XCTAssertTrue(HostedAccessibility.activate(sidebar))
    }

    private func secondaryReplyShows(_ title: String, in window: UIWindow) -> Bool {
        HostedAccessibility.elements(in: window).contains {
            $0.accessibilityLabel == "\(title) reply" && $0.accessibilityFrame.midX > window.bounds.midX
        }
    }

    private func composerCount(in window: UIWindow) -> Int {
        HostedAccessibility.elements(in: window).filter { $0.accessibilityLabel == "Send" }.count
    }

    /// A drag of the sidebar row titled `title`, begun through the row's own drag source.
    private func liftSidebarChat(_ title: String, in window: UIWindow) async throws -> HostedSidebarDrag {
        let row = try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix(title) == true && $0.accessibilityCustomActions?.isEmpty == false
        }
        let drag = HostedSidebarDrag(window: window, test: self,
                                     point: CGPoint(x: row.accessibilityFrame.midX, y: row.accessibilityFrame.midY))
        drag.endSource = try XCTUnwrap(liftDrag(drag.session, in: window), "The sidebar row \(title) has no drag source")
        XCTAssertTrue(drag.session.hasItemsConforming(toTypeIdentifiers: ["dev.kil.talaria.sidebar-chat"]),
                      "The row's drag must carry its chat")
        return drag
    }

    private func requireArrangement() throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("The companion page needs iOS 27.1's ArrangementView") }
    }

    /// The fixture chat opened from the sidebar in a window of `size`, with the companion run started when `writes`.
    /// A `display` lets the test fold the Duo; `reducesMotion` forces Reduce Motion on; `animated` lets panels move.
    private func openCompanionChat(
        _ scenario: [String],
        size: CGSize,
        compact: Bool = false,
        writes: Bool = true,
        display: HostedDuoDisplay? = nil,
        reducesMotion: Bool = false,
        animated: Bool = false
    ) async throws -> UIWindow {
        let fixture = try FixtureApp(scenario, for: self)
        let list = AnyView(fixture.sessionList().environment(\._accessibilityReduceMotion, reducesMotion))
        let content = display.map { AnyView(FoldingDisplay(display: $0, content: list)) } ?? list
        let window = try hostWindow(content, size: size, animationsEnabled: animated) {
            $0.horizontalSizeClass = compact ? .compact : .regular
            $0.verticalSizeClass = .regular
        }
        try await openSidebar(in: window)
        let row = try await requireElement(in: window, "Missing deterministic session fixture") {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
        }
        HostedAccessibility.activate(row)
        if writes {
            try await sendFromComposer("Write the demo files", in: window)
            _ = try await requireElement(in: window, "The run never streamed") { $0.accessibilityLabel?.contains("Writing Alpha.swift.") == true }
        }
        return window
    }

    /// The companion page's title naming `file`, on the page's own bar right of the chat.
    private func companionTitle(_ file: String, in window: UIWindow, timeout: TimeInterval = 10) async -> NSObject? {
        var found: NSObject?
        _ = await awaitCondition(timeout: timeout) {
            found = self.elements(in: window).first {
                $0.accessibilityLabel == file && !($0 is UIControl) && $0.accessibilityFrame.minX > window.bounds.width / 3
            }
            return found != nil
        }
        return found
    }

    private func transcriptText(_ text: String, in window: UIWindow) async -> NSObject? {
        await awaitElement(in: window) { $0.accessibilityLabel?.contains(text) == true }
    }

    /// The companion page's heading, the name of the file it shows, right of the chat (TAL-1539).
    private func companionPage(in window: UIWindow) -> NSObject? {
        let names = Set(UITestFixtureURLProtocol.companionFiles.map { ($0 as NSString).lastPathComponent })
        return elements(in: window).first {
            names.contains($0.accessibilityLabel ?? "") && $0.accessibilityTraits.contains(.header) && !($0 is UIControl)
                && $0.accessibilityFrame.minX > window.bounds.width / 3
        }
    }

    /// The page's opacity as drawn: every view above the file's scroll view, below its heading.
    private func companionPageOpacity(in window: UIWindow) -> Float? {
        guard let file = companionPageScrollView(in: window) else { return nil }
        return sequence(first: file as UIView, next: \.superview).reduce(Float(1)) { $0 * ($1.layer.presentation() ?? $1.layer).opacity }
    }

    /// A bar button drawn in the window, not one folded away or left on a bar the system does not show.
    private func drawnBarButton(_ label: String, in window: UIWindow) async -> UIControl? {
        var found: UIControl?
        _ = await awaitCondition {
            found = self.barButtonDrawn(label, in: window)
            return found != nil
        }
        return found
    }

    private func barButtonDrawn(_ label: String, in window: UIWindow) -> UIControl? {
        elements(in: window).lazy.compactMap { $0 as? UIControl }.first {
            $0.accessibilityLabel == label && $0.bounds.width > 0 && window.bounds.intersects($0.accessibilityFrame)
        }
    }

    private func isBarButtonDrawn(_ label: String, in window: UIWindow) -> Bool { barButtonDrawn(label, in: window) != nil }

    /// The chat's Companion Page item among the detail column's bar items.
    private func companionPageItem(in window: UIWindow) -> UIBarButtonItem? { detailBarItem("Companion Page", in: window) }

    /// The detail column's bar item titled `title`.
    private func detailBarItem(_ title: String, in window: UIWindow) -> UIBarButtonItem? {
        guard let detail = HostedAccessibility.splitViewController(under: window.rootViewController)?.viewController(for: .secondary)
        else { return nil }
        return HostedAccessibility.toolbarItems(under: detail).first {
            $0.title == title || $0.accessibilityLabel == title || $0.primaryAction?.title == title
        }
    }

    private func barItemTitles(in window: UIWindow) -> [String] {
        HostedAccessibility.toolbarItems(in: window).compactMap { $0.title ?? $0.accessibilityLabel ?? $0.primaryAction?.title }.sorted()
    }

    private func pressCompanionPageButton(in window: UIWindow) async throws {
        // The keyboard the send left up would cover the bar's lower items.
        window.endEditing(true)
        // A crowded bar folds the item into its overflow menu, as it does Files. The committed bar has placed it.
        commitDisplay(of: window)
        let button: NSObject? = barButtonDrawn("Companion Page", in: window)
        press(try XCTUnwrap(button ?? HostedAccessibility.toolbarAction("Companion Page", in: window), "The chat has no Companion Page button"))
    }

    func testDuoInnerLandscapeShowsTheFileTheAgentWritesBesideTheChat() async throws {
        try requireArrangement()
        let window = try await openCompanionChat(["--ui-test-chat-companion"], size: HostedSize.duoInnerLandscape)
        let alpha = frame(await companionTitle("Alpha.swift", in: window))
        let transcript = frame(await transcriptText("Writing Alpha.swift.", in: window))
        XCTAssertFalse(alpha.isEmpty, "The companion page never showed the first file")
        XCTAssertFalse(transcript.isEmpty, "The page covered the chat")
        XCTAssertLessThanOrEqual(transcript.maxX, alpha.minX + 1, "The companion page overlaps the chat")
        attachHostedScreenshot(window, name: "duo-inner-landscape-companion-alpha")

        UITestFixtureURLProtocol.advanceCompanionRun()
        let beta = frame(await companionTitle("Beta.swift", in: window))
        XCTAssertFalse(beta.isEmpty, "The page did not turn to the next file")
        let streamed = frame(await transcriptText("Writing Beta.swift.", in: window))
        XCTAssertFalse(streamed.isEmpty, "The transcript stopped streaming")
        XCTAssertLessThanOrEqual(streamed.maxX, beta.minX + 1, "The companion page overlaps the chat")
        attachHostedScreenshot(window, name: "duo-inner-landscape-companion-beta")
        // TAL-1546: the page's first split keeps the chat, so its first load is the only one until the run ends.
        let loads = UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == "/api/session" } }
        XCTAssertEqual(loads.count, 1, "The companion page reloaded the running chat")
    }

    /// TAL-1539: the bar's Companion Page button hides the page and shows it again without reloading the chat. While
    /// the page shows, the chat keeps the Duo's vertical bar, the button and the page's own controls in it.
    func testTheCompanionPageButtonHidesThePageUntilPressedAgain() async throws {
        let window = try await openCompanionChatWithItsPageButton()
        let alpha = frame(await companionTitle("Alpha.swift", in: window))

        let answeredBeforeHiding = UITestFixtureURLProtocol.answeredPaths.withLock { $0.count }
        try await hideTheCompanionPage(in: window, "The button did not hide the page")
        let prompt = frame(await transcriptText("Write the demo files", in: window))
        XCTAssertGreaterThan(prompt.maxX, alpha.minX + 50, "The chat did not fill the pane the page left")
        try await assertTheChatKeepsTheBar(in: window, pageShows: false, "hiding the page")
        attachHostedScreenshot(window, name: "duo-inner-landscape-companion-hidden")

        try await pressCompanionPageButton(in: window)
        let alphaAgain = await companionTitle("Alpha.swift", in: window)
        XCTAssertNotNil(alphaAgain, "Pressing the button again did not show the page")
        try await assertTheChatKeepsTheBar(in: window, pageShows: true, "showing the page again")
        // A rebuilt chat reloads its session, and a reload mid-run can drop rows the stream just added.
        let reloads = UITestFixtureURLProtocol.answeredPaths.withLock { $0.dropFirst(answeredBeforeHiding).filter { $0 == "/api/session" } }
        XCTAssertEqual(reloads, [], "Hiding and showing the page reloaded the chat")
        attachHostedScreenshot(window, name: "duo-inner-landscape-companion-shown-again")
        try await hideTheCompanionPage(in: window, "The button did not hide the page a second time")
    }

    /// TAL-1539: a new file from the run does not reopen a page the reader hid.
    func testANewFileLeavesAHiddenCompanionPageHidden() async throws {
        let window = try await openCompanionChatWithItsPageButton()
        try await hideTheCompanionPage(in: window, "The button did not hide the page")

        UITestFixtureURLProtocol.advanceCompanionRun()
        _ = try await requireElement(in: window, "The run stopped") { $0.accessibilityLabel?.contains("Writing Beta.swift.") == true }
        commitDisplay(of: window)
        XCTAssertNil(companionPage(in: window), "A new file reopened the hidden page")
    }

    /// TAL-1539: folding and opening the Duo does not reopen a page the reader hid; the button still shows it after.
    func testAFoldLeavesAHiddenCompanionPageHidden() async throws {
        let display = HostedDuoDisplay()
        let window = try await openCompanionChatWithItsPageButton(display: display)
        try await hideTheCompanionPage(in: window, "The button did not hide the page")

        foldDuo(window, display: display, inner: HostedSize.duoInnerLandscape, closed: true)
        foldDuo(window, display: display, inner: HostedSize.duoInnerLandscape, closed: false)
        _ = try await requireElement(in: window, "Opening the Duo lost the chat") { $0.accessibilityLabel?.contains("Writing Alpha.swift.") == true }
        commitDisplay(of: window)
        XCTAssertNil(companionPage(in: window), "Folding reopened the hidden page")

        try await pressCompanionPageButton(in: window)
        let alpha = await companionTitle("Alpha.swift", in: window)
        XCTAssertNotNil(alpha, "Pressing the button again did not show the page")
        try await assertTheChatKeepsTheBar(in: window, pageShows: true, "showing the page after a fold")
    }

    /// The companion chat on the Duo's inner landscape with the page showing the first file and the chat's bar holding
    /// its Companion Page button.
    private func openCompanionChatWithItsPageButton(display: HostedDuoDisplay? = nil) async throws -> UIWindow {
        try requireArrangement()
        let window = try await openCompanionChat(["--ui-test-chat-companion"], size: HostedSize.duoInnerLandscape, display: display)
        let alpha = frame(await companionTitle("Alpha.swift", in: window))
        XCTAssertFalse(alpha.isEmpty, "The companion page never showed the first file")
        let ready = await awaitCondition { self.companionPageItem(in: window) != nil }
        XCTAssertTrue(ready, "Detail items: \(barItemTitles(in: window))")
        // The keyboard the send left up would fold the bar's items into its overflow menu.
        window.endEditing(true)
        try await assertTheChatKeepsTheBar(in: window, pageShows: true, "the first file")
        return window
    }

    /// Presses Companion Page and waits for the page to fade out, its controls with it, and for the sidebar column the
    /// reader had open before the page took its room to come back on its own (TAL-2706).
    private func hideTheCompanionPage(in window: UIWindow, _ failure: String,
                                      file: StaticString = #filePath, line: UInt = #line) async throws {
        try await pressCompanionPageButton(in: window)
        let hidden = await awaitCondition { self.companionPage(in: window) == nil && !self.isBarButtonDrawn("Follow", in: window) }
        XCTAssertTrue(hidden, failure, file: file, line: line)
        let split = try XCTUnwrap(HostedAccessibility.splitViewController(under: window.rootViewController), file: file, line: line)
        let columnBack = await awaitCondition { split.displayMode == .oneBesideSecondary }
        XCTAssertTrue(columnBack, "Hiding the page did not bring back the sidebar column", file: file, line: line)
    }

    /// The chat's bar is the one drawn, its Companion Page button reading whether the page shows, with the page's Follow
    /// beside it while it does.
    private func assertTheChatKeepsTheBar(in window: UIWindow, pageShows: Bool, _ moment: String,
                                          file: StaticString = #filePath, line: UInt = #line) async throws {
        let button = await drawnBarButton("Companion Page", in: window)
        XCTAssertNotNil(button, "After \(moment) the chat's Companion Page button is not drawn", file: file, line: line)
        XCTAssertEqual(companionPageItem(in: window)?.isSelected, pageShows,
                       "After \(moment) the button reads \(pageShows ? "unpressed" : "pressed")", file: file, line: line)
        // Hiding the page already waited for its Follow to go; the committed bar shows whether it came back.
        let follow: UIControl?
        if pageShows {
            follow = await drawnBarButton("Follow", in: window)
        } else {
            commitDisplay(of: window)
            follow = barButtonDrawn("Follow", in: window)
        }
        XCTAssertEqual(follow != nil, pageShows, "After \(moment) the page's Follow is \(pageShows ? "not " : "")drawn",
                       file: file, line: line)
    }

    /// TAL-1539: the Sidebar button keeps working beside the companion page. While the page shows, opening the column
    /// takes the page's room and hides it, as it does Files; once the page is hidden the button opens and closes the
    /// column again.
    func testTheSidebarButtonStillWorksBesideTheCompanionPage() async throws {
        try requireArrangement()
        let window = try await openCompanionChat(["--ui-test-chat-companion"], size: HostedSize.duoInnerLandscape)
        let split = try await requireCompanionPageWithClosedSidebar(in: window)
        window.endEditing(true)

        try await pressSidebar(in: window, opens: true)
        let pageHid = await awaitCondition { self.companionPage(in: window) == nil }
        XCTAssertTrue(pageHid, "The sidebar column opened over the companion page")
        XCTAssertEqual(companionPageItem(in: window)?.isSelected, false, "The Companion Page button reads pressed")

        try await pressCompanionPageButton(in: window)
        let shown = await companionTitle("Alpha.swift", in: window)
        XCTAssertNotNil(shown, "The Companion Page button did not bring the page back")
        let closedForPage = await awaitCondition { split.displayMode != .oneBesideSecondary }
        XCTAssertTrue(closedForPage, "The page came back without its room")

        // Bringing the page back closed the column by the reader's choice, so hiding the page leaves it closed.
        try await pressCompanionPageButton(in: window)
        _ = await awaitCondition { self.companionPage(in: window) == nil }
        for opens in [true, false] { try await pressSidebar(in: window, opens: opens) }
    }

    /// TAL-1540: the first Sidebar press suspends the page and the second brings it back as the reader left it, Changes
    /// on, the chat fitting its pane and keeping the reader's draft each time.
    func testTheSecondSidebarPressBringsBackTheSuspendedCompanionPage() async throws {
        let (window, split) = try await openChatBesideCompanionPage()
        // The reader's draft survives both presses.
        let draft = "Keep this draft"
        try await typeIntoComposer(draft, in: window)
        window.endEditing(true)
        let changes = await drawnBarButton("Changes", in: window)
        press(try XCTUnwrap(changes, "The page offers no Changes"))
        let changesOn = await awaitCondition { self.detailBarItem("Changes", in: window)?.isSelected == true }
        XCTAssertTrue(changesOn, "Changes did not turn on")
        attachHostedScreenshot(window, name: "duo-companion-beside-chat")
        for opens in [true, false] {
            let moment = opens ? "opening the column" : "closing the column"
            try await pressSidebar(in: window, opens: opens)
            let settled = await awaitCondition { (self.companionPage(in: window) == nil) == opens }
            XCTAssertTrue(settled, "\(moment.capitalized) left the page \(opens ? "shown" : "hidden")")
            XCTAssertEqual(companionPageItem(in: window)?.isSelected, !opens, "After \(moment) the Companion Page button misreads")
            if !opens {
                let keptChanges = await awaitCondition { self.detailBarItem("Changes", in: window)?.isSelected == true }
                XCTAssertTrue(keptChanges, "The page came back with Changes off")
            }
            let kept = await awaitCondition { self.composerDraftText(in: window) == draft }
            XCTAssertTrue(kept, "After \(moment) the composer holds \(String(describing: composerDraftText(in: window)))")
            let paneMaxX = opens ? window.bounds.maxX : frame(await companionTitle("Alpha.swift", in: window)).minX
            try await assertTheChatLiesInsideItsPane(in: window, split: split, paneMaxX: paneMaxX, "after \(moment)")
            attachHostedScreenshot(window, name: opens ? "duo-companion-suspended-by-sidebar" : "duo-companion-restored-by-sidebar")
        }
    }

    /// TAL-1540: the page the column suspends comes back at the reader's place in its file, not at the file's top.
    func testTheSuspendedCompanionPageComesBackAtTheReadersPlace() async throws {
        try requireArrangement()
        let window = try await openCompanionChat([UITestFixtureEnvironment.companionFocusArgument], size: HostedSize.duoInnerLandscape,
                                                 writes: false)
        let gamma = await companionTitle("Gamma.swift", in: window)
        XCTAssertNotNil(gamma, "The companion page never showed")
        var file: UIScrollView?
        let scrollable = await awaitCondition {
            file = self.companionPageScrollView(in: window)
            return (file?.contentSize.height ?? 0) > (file?.bounds.height ?? 0) + 400
        }
        XCTAssertTrue(scrollable, "The page's file never ran past its pane")
        let reading = try XCTUnwrap(file).contentOffset.y + 400
        file?.setContentOffset(CGPoint(x: 0, y: reading), animated: false)
        settle(window: window)
        for opens in [true, false] { try await pressSidebar(in: window, opens: opens) }
        let kept = await awaitCondition {
            abs((self.companionPageScrollView(in: window)?.contentOffset.y ?? 0) - reading) < 1
        }
        XCTAssertTrue(kept, "The page came back at \(String(describing: companionPageScrollView(in: window)?.contentOffset.y)), "
                      + "not the reader's \(reading)")
    }

    /// A file's rows can still be loading in the frame the reader scrolls. SwiftUI runs a scroll observer only a few times
    /// per frame, so one that also followed the content's height missed the scroll and the page came back at its top
    /// (TAL-2706).
    func testTheReadersPlaceIsKeptWhenTheFileGrowsInTheSameFrame() throws {
        let file = GrowingFile()
        let window = try hostWindow(GrowingFileView(file: file))
        commitDisplay(of: window)
        let scroll = try XCTUnwrap(window.firstView(ofType: UIScrollView.self))
        file.height = 2000
        RunLoop.current.run(until: Date())
        scroll.setContentOffset(CGPoint(x: 0, y: 400), animated: false)
        commitDisplay(of: window)
        XCTAssertEqual(scroll.contentOffset.y, 400, "The file never scrolled")
        XCTAssertEqual(file.place.y, 400, "The reader's place was lost")
    }

    /// TAL-1540: a page the reader hid with its own button stays hidden as the Sidebar button closes and opens the column.
    /// Hiding the page gives the column its room back, so the first press closes it.
    func testSidebarPressesLeaveAHiddenCompanionPageHidden() async throws {
        let (window, _) = try await openChatBesideCompanionPage()
        try await hideTheCompanionPage(in: window, "The Companion Page button did not hide the page")
        for opens in [false, true] {
            try await pressSidebar(in: window, opens: opens)
            // A page the column brings back is on screen on the turn before the column moves.
            commitDisplay(of: window)
            XCTAssertNil(companionPage(in: window), "A Sidebar press brought back the page the reader hid")
        }
    }

    /// TAL-1540: as the column opens, the page slides out with it in the same frames, the chat taking its width first.
    func testTheCompanionPageSlidesOutAsTheSidebarColumnOpens() async throws {
        try await assertThePageMovesWithTheColumn(opening: true, reducesMotion: false)
    }

    /// TAL-1540: as the column closes, the suspended page slides back with it in the same frames.
    func testTheSuspendedCompanionPageSlidesBackAsTheSidebarColumnCloses() async throws {
        try await assertThePageMovesWithTheColumn(opening: false, reducesMotion: false)
    }

    /// TAL-1540: under Reduce Motion the page leaves in the same frame the column jumps open.
    func testUnderReduceMotionTheCompanionPageLeavesAsTheColumnJumpsOpen() async throws {
        try await assertThePageMovesWithTheColumn(opening: true, reducesMotion: true)
    }

    /// TAL-1540: under Reduce Motion the suspended page returns in the same frame the column jumps closed.
    func testUnderReduceMotionTheSuspendedCompanionPageReturnsAsTheColumnJumpsClosed() async throws {
        try await assertThePageMovesWithTheColumn(opening: false, reducesMotion: true)
    }

    /// The fixture chat at the Duo's inner landscape with its page showing in the sidebar column's room.
    private func openChatBesideCompanionPage(reducesMotion: Bool = false,
                                             animated: Bool = false) async throws -> (UIWindow, UISplitViewController) {
        try requireArrangement()
        let window = try await openCompanionChat(["--ui-test-chat-companion"], size: HostedSize.duoInnerLandscape,
                                                 reducesMotion: reducesMotion, animated: animated)
        let split = try XCTUnwrap(HostedAccessibility.splitViewController(under: window.rootViewController))
        let alpha = await companionTitle("Alpha.swift", in: window)
        XCTAssertNotNil(alpha, "The companion page never showed")
        let pageHasRoom = await awaitCondition { split.displayMode != .oneBesideSecondary }
        XCTAssertTrue(pageHasRoom, "The page did not take the sidebar column's room")
        window.endEditing(true)
        return (window, split)
    }

    /// Presses Sidebar with the column on the other side, then waits for it to move. A column already where the press
    /// should take it would pass that wait on the state from before the press (TAL-2706).
    private func pressSidebar(in window: UIWindow, opens: Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
        let split = try XCTUnwrap(HostedAccessibility.splitViewController(under: window.rootViewController), file: file, line: line)
        let ready = await awaitCondition { (split.displayMode == .oneBesideSecondary) != opens }
        XCTAssertTrue(ready, "The column was already \(opens ? "open" : "closed") before the Sidebar press", file: file, line: line)
        let button = await barButton("Sidebar", in: window) { window.bounds.contains($0) }
        press(try XCTUnwrap(button, "The chat has no Sidebar button", file: file, line: line))
        let moved = await awaitCondition { (split.displayMode == .oneBesideSecondary) == opens }
        XCTAssertTrue(moved, "The Sidebar button did not \(opens ? "open" : "close") the column", file: file, line: line)
    }

    /// The press `opening` or closing the column beside the page, sampled frame by frame in a window that animates; a
    /// close first opens the column unsampled.
    private func assertThePageMovesWithTheColumn(opening: Bool, reducesMotion: Bool) async throws {
        let (window, split) = try await openChatBesideCompanionPage(reducesMotion: reducesMotion, animated: true)
        let loaded = await awaitCondition { self.companionPageScrollView(in: window) != nil }
        XCTAssertTrue(loaded, "The page shows no file")
        let pageWidth = try XCTUnwrap(companionPageScrollView(in: window)).bounds.width
        if !opening {
            try await pressSidebar(in: window, opens: true)
            let opened = await awaitCondition { self.companionPage(in: window) == nil }
            XCTAssertTrue(opened, "The column did not open in the page's room")
            _ = await awaitQuiet { self.transcriptScrollView(in: window)?.bounds.width }
        }
        let motion = try await sampleSidebarPress(in: window, split: split, pageWidth: pageWidth)
        let settled = await awaitCondition { (split.displayMode == .oneBesideSecondary) == opening }
        XCTAssertTrue(settled, "The column did not \(opening ? "open" : "close")")
        motion.assertCoordinated(opening ? "opening the column" : "closing the column", reducesMotion: reducesMotion)
    }

    /// Each committed frame of one Sidebar press: the column's trailing edge and the page's leading edge as drawn, and the
    /// chat transcript's laid-out width. A hidden column's edge is the window's leading edge; a page off screen, its
    /// trailing edge.
    @MainActor private struct SidebarPressMotion {
        struct Sample { let column: CGFloat; let page: CGFloat; let chat: CGFloat? }
        /// The chat's width before the press; the destination width can land before the first committed frame.
        var chatBefore: CGFloat?
        var samples: [Sample] = []

        /// How far each frame's `edge` has moved from where it started toward where it ended.
        private func progress(_ edge: (Sample) -> CGFloat) -> [CGFloat] {
            guard let first = samples.first.map(edge), let last = samples.last.map(edge), abs(last - first) > 1 else {
                return samples.map { _ in 0 }
            }
            return samples.map { (edge($0) - first) / (last - first) }
        }

        /// Whether some committed frame drew `edge` strictly between where it started and where it ended. A loaded runner
        /// can commit a single frame inside a slide, near either end, so any such frame tells a slide from a jump.
        private func drawsBetweenEnds(_ edge: (Sample) -> CGFloat) -> Bool {
            guard let first = samples.first.map(edge), let last = samples.last.map(edge) else { return false }
            return samples.map(edge).contains { abs($0 - first) > 0.5 && abs($0 - last) > 0.5 }
        }

        /// The panels move in the same frames: each frame finds them the same way along their moves, a slide drawing a
        /// frame between its ends and a jump none. The slow host commits few frames, so the test compares progress rather
        /// than counting moving frames.
        func assertCoordinated(_ moment: String, reducesMotion: Bool, file: StaticString = #filePath, line: UInt = #line) {
            let moment = "\(moment) (frames column/page/chat: \(trace))"
            let column = progress(\.column)
            let page = progress(\.page)
            XCTAssertGreaterThan(abs((samples.last?.column ?? 0) - (samples.first?.column ?? 0)), 1,
                                 "The column did not move while \(moment)", file: file, line: line)
            XCTAssertGreaterThan(abs((samples.last?.page ?? 0) - (samples.first?.page ?? 0)), 1,
                                 "The page did not move while \(moment)", file: file, line: line)
            for index in samples.indices where abs(column[index] - page[index]) > 0.35 {
                XCTFail("Frame \(index) found the column \(Int(column[index] * 100))% and the page \(Int(page[index] * 100))% "
                        + "along while \(moment)", file: file, line: line)
            }
            if reducesMotion {
                XCTAssertFalse(drawsBetweenEnds(\.column) || drawsBetweenEnds(\.page),
                               "Under Reduce Motion a panel slid while \(moment)", file: file, line: line)
            } else {
                XCTAssertTrue(drawsBetweenEnds(\.column) && drawsBetweenEnds(\.page),
                              "A panel jumped while \(moment)", file: file, line: line)
            }

            let widths = ([chatBefore] + samples.map(\.chat)).compactMap { $0 }
                .reduce(into: [CGFloat]()) { widths, width in
                    if widths.last.map({ abs($0 - width) > 0.5 }) ?? true { widths.append(width) }
                }
            XCTAssertEqual(widths.count, 2, "While \(moment) the chat took widths \(widths), not one change", file: file, line: line)
            if let change = samples.indices.first(where: { samples[$0].chat.map { abs($0 - (chatBefore ?? $0)) > 0.5 } ?? false }),
               let firstMove = column.indices.first(where: { column[$0] > 0.05 || page[$0] > 0.05 }) {
                XCTAssertLessThanOrEqual(change, firstMove, "While \(moment) the chat changed width after the panels began to move",
                                         file: file, line: line)
            }
        }

        /// Each frame's edges, for a failure's report.
        var trace: String {
            samples.enumerated().map { index, sample in
                "\(index):\(Int(sample.column))/\(Int(sample.page))/\(sample.chat.map { String(Int($0)) } ?? "-")"
            }.joined(separator: " ")
        }
    }

    /// Presses Sidebar and samples every committed frame until both panels settle. The page is the scroll view `pageWidth`
    /// wide: the one sliding replaces the one beside the chat.
    private func sampleSidebarPress(in window: UIWindow, split: UISplitViewController,
                                    pageWidth: CGFloat) async throws -> SidebarPressMotion {
        func presented(_ view: UIView?) -> CGRect? {
            guard let view, view.window === window else { return nil }
            guard let layer = view.layer.presentation(), let windowLayer = window.layer.presentation() else {
                return view.convert(view.bounds, to: window)
            }
            return layer.convert(layer.bounds, to: windowLayer)
        }
        // The accessibility tree trails the drawn frames, so both panes are found in the view tree.
        var page: UIView?
        func pageView() -> UIView? {
            if let page, page.window === window { return page }
            page = window.firstView(ofType: UIScrollView.self) {
                !($0 is UICollectionView) && abs($0.bounds.width - pageWidth) < 2 && $0.bounds.height > window.bounds.height / 2
                    && $0.convert($0.bounds, to: window).minX >= window.bounds.width / 3
            }
            return page
        }
        let button = await barButton("Sidebar", in: window) { window.bounds.contains($0) }
        let sidebar = try XCTUnwrap(button, "The chat has no Sidebar button")
        var motion = SidebarPressMotion()
        motion.chatBefore = transcriptScrollView(in: window)?.bounds.width
        func edges() -> [CGFloat] {
            [max(0, presented(split.viewController(for: .primary)?.view)?.maxX ?? 0),
             min(window.bounds.maxX, presented(pageView())?.minX ?? window.bounds.maxX)]
        }
        let showedColumn = split.displayMode == .oneBesideSecondary
        // The first frame is each panel's start: a page still easing into place would read as a slide.
        let still = await awaitQuiet(edges)
        XCTAssertNotNil(still, "The panels never came to rest before the Sidebar press")
        try await sampleCommittedLayouts(in: window) {
            let edges = edges()
            motion.samples.append(.init(column: edges[0], page: edges[1], chat: self.transcriptScrollView(in: window)?.bounds.width))
        } during: {
            press(sidebar)
            // Both panels have arrived once the column has its new mode and neither drawn edge moves.
            _ = await awaitCondition { (split.displayMode == .oneBesideSecondary) != showedColumn }
            _ = await awaitQuiet(edges)
        }
        return motion
    }

    /// The chat transcript's scroll view.
    private func transcriptScrollView(in window: UIWindow) -> UIScrollView? {
        window.firstView(ofType: ChatMessageMenuHostView.self)?.superview.flatMap {
            sequence(first: $0, next: \.superview).first { $0 is UIScrollView } as? UIScrollView
        }
    }

    /// The scroll view of the companion page's file, below its heading.
    private func companionPageScrollView(in window: UIWindow) -> UIScrollView? {
        guard let heading = companionPage(in: window)?.accessibilityFrame else { return nil }
        func find(_ view: UIView) -> UIScrollView? {
            if let scroll = view as? UIScrollView, view.window != nil {
                let frame = scroll.convert(scroll.bounds, to: nil)
                if frame.minX >= heading.minX - 32, frame.minY >= heading.maxY - 8 { return scroll }
            }
            for subview in view.subviews {
                if let scroll = find(subview) { return scroll }
            }
            return nil
        }
        return find(window)
    }

    /// TAL-1538: with the sidebar column already hidden, a page the agent opens takes no room from the column, so the
    /// chat must narrow to its pane on its own. Nothing in it may start off the pane's leading edge. Opening the column
    /// then hides the page, and the chat fits the pane beside the column.
    func testBesideTheCompanionPageTheChatStaysInsideItsPane() async throws {
        try requireArrangement()
        let window = try await openCompanionChat(["--ui-test-chat-companion"], size: HostedSize.duoInnerLandscape, writes: false)
        let split = try XCTUnwrap(HostedAccessibility.splitViewController(under: window.rootViewController))
        try await pressSidebar(in: window, opens: false)

        // The page inserts while the chat still holds the split's full-width target; no frame may draw it clipped.
        var samples = 0
        var clipped: [CGRect] = []
        var page = CGRect.null
        try await sampleCommittedLayouts(in: window) {
            samples += 1
            if let composer = self.composerFrame(in: window), composer.minX < -0.5 { clipped.append(composer) }
        } during: {
            try await sendFromComposer("Write the demo files", in: window)
            _ = await companionTitle("Alpha.swift", in: window)
            _ = await awaitQuiet { self.composerFrame(in: window) }
            page = frame(await companionTitle("Alpha.swift", in: window))
            commitDisplay(of: window)
        }
        XCTAssertFalse(page.isEmpty, "The companion page never showed")
        XCTAssertGreaterThan(samples, 0, "The page's insertion must sample committed layouts")
        XCTAssertEqual(clipped, [], "The composer started off the chat pane's leading edge in \(clipped.count) of \(samples) frames")
        window.endEditing(true)
        try await assertTheChatLiesInsideItsPane(in: window, split: split, paneMaxX: page.minX, "beside the page")
        attachHostedScreenshot(window, name: "duo-inner-landscape-companion-chat-in-pane")

        try await pressSidebar(in: window, opens: true)
        let pageHidden = await awaitCondition { self.companionPage(in: window) == nil }
        XCTAssertTrue(pageHidden, "The column opened without hiding the page")
        try await assertTheChatLiesInsideItsPane(in: window, split: split, paneMaxX: window.bounds.maxX, "with the column shown")
    }

    /// The transcript's newest row and the composer lie inside the chat's pane: from the detail column's leading edge to
    /// `paneMaxX`. A chat block wider than its pane overflows that leading edge and is clipped there.
    private func assertTheChatLiesInsideItsPane(in window: UIWindow, split: UISplitViewController, paneMaxX: CGFloat,
                                                _ moment: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        let detail = try XCTUnwrap(split.viewController(for: .secondary)?.view, file: file, line: line)
        var pane = CGRect.null
        var row = CGRect.null
        var composer = CGRect.null
        // The pane settles once the column finishes moving; the chat must then fit it.
        _ = await awaitCondition {
            let detailFrame = detail.convert(detail.bounds, to: window)
            pane = CGRect(x: detailFrame.minX, y: detailFrame.minY, width: paneMaxX - detailFrame.minX, height: detailFrame.height)
            row = self.frame(self.elements(in: window).first { $0.accessibilityLabel?.contains("Writing Alpha.swift.") == true })
            composer = self.composerFrame(in: window) ?? .null
            return !row.isNull && !composer.isNull && [row, composer].allSatisfy { $0.minX >= pane.minX - 0.5 && $0.maxX <= pane.maxX + 0.5 }
        }
        for (name, element) in [("newest row", row), ("composer", composer)] {
            XCTAssertFalse(element.isNull, "\(moment) the chat shows no \(name)", file: file, line: line)
            XCTAssertGreaterThanOrEqual(element.minX, pane.minX - 0.5,
                "\(moment) the \(name) \(element) starts off the leading edge of its pane \(pane)", file: file, line: line)
            XCTAssertLessThanOrEqual(element.maxX, pane.maxX + 0.5,
                "\(moment) the \(name) \(element) runs past its pane \(pane)", file: file, line: line)
        }
    }

    /// TAL-1539: with Open the Agent's File Automatically off, a chat opens without its page until the button.
    func testWithAutoOpenOffAChatShowsNoPageUntilTheButton() async throws {
        try requireArrangement()
        let key = ChatTranscriptDisplaySettings.opensCompanionPageKey
        UserDefaults.standard.set(false, forKey: key)
        addTeardownBlock { UserDefaults.standard.removeObject(forKey: key) }
        let window = try await openCompanionChat([UITestFixtureEnvironment.companionFocusArgument], size: HostedSize.duoInnerLandscape, writes: false)
        _ = try await requireElement(in: window, "The transcript never loaded", where: FixtureApp.isLoadedTranscriptRow)
        let offered = await awaitCondition { self.companionPageItem(in: window) != nil }
        XCTAssertTrue(offered, "The chat offers no Companion Page button")
        XCTAssertNil(companionPage(in: window), "The chat opened its page with the setting off")
        XCTAssertEqual(companionPageItem(in: window)?.isSelected, false)

        try await pressCompanionPageButton(in: window)
        let gamma = await companionTitle("Gamma.swift", in: window)
        XCTAssertNotNil(gamma, "The button did not show the page")
    }

    /// TAL-1539: the page fades in rather than popping in on its first frame.
    func testTheCompanionPageFadesIn() async throws {
        try requireArrangement()
        let window = try await openCompanionChat([UITestFixtureEnvironment.companionFocusArgument], size: HostedSize.duoInnerLandscape, writes: false)
        var first: Float?
        _ = await awaitCondition(timeout: 10) {
            first = self.companionPageOpacity(in: window)
            return first != nil
        }
        XCTAssertLessThan(try XCTUnwrap(first, "The companion page never showed"), 1, "The page popped in at full opacity")
        let opaque = await awaitCondition { (self.companionPageOpacity(in: window) ?? 0) >= 0.999 }
        XCTAssertTrue(opaque, "The page never finished fading in: \(String(describing: companionPageOpacity(in: window)))")
    }

    /// TAL-1539: under Reduce Motion the page appears at full opacity.
    func testUnderReduceMotionTheCompanionPageAppearsWithoutFading() async throws {
        try requireArrangement()
        let window = try await openCompanionChat([UITestFixtureEnvironment.companionFocusArgument], size: HostedSize.duoInnerLandscape,
                                                 writes: false, reducesMotion: true)
        var first: Float?
        _ = await awaitCondition(timeout: 10) {
            first = self.companionPageOpacity(in: window)
            return first != nil
        }
        XCTAssertEqual(try XCTUnwrap(first, "The companion page never showed"), 1, accuracy: 0.001, "The page faded under Reduce Motion")
    }

    /// TAL-1541: dragging the page's divider 100pt toward the leading edge widens the page by 100pt. The chat keeps its
    /// width while the finger moves and takes its new width once, as the finger lifts, at the reader's row.
    func testDraggingTheCompanionPageDividerWidensThePageAndTheChatSnapsOnce() async throws {
        let window = try await openChatBesideCompanionDivider()
        let reading = try await scrollReaderToMiddle(in: window)
        let divider = try await companionPageDivider(in: window)
        let before = try await settledCompanionPageWidth(in: window)
        let chatBefore = try XCTUnwrap(transcriptScrollView(in: window)?.bounds.width)

        divider.panned(ScriptedPan(state: .began, x: 0))
        divider.panned(ScriptedPan(state: .changed, x: -100))
        let widened = await awaitCondition { abs((self.companionPageWidth(in: window) ?? 0) - before - 100) <= 1 }
        XCTAssertTrue(widened, "The page is \(String(describing: companionPageWidth(in: window))) wide mid-drag, not \(before + 100)")
        XCTAssertEqual(transcriptScrollView(in: window)?.bounds.width, chatBefore, "The chat re-wrapped while the finger moved")
        attachHostedScreenshot(window, name: "duo-inner-landscape-companion-divider-dragging")

        // The release's own update can reach the first committed frame, so the width before it starts the record.
        var widths = [chatBefore]
        try await sampleCommittedLayouts(in: window) {
            if let width = self.transcriptScrollView(in: window)?.bounds.width, widths.last != width { widths.append(width) }
        } during: {
            divider.panned(ScriptedPan(state: .ended, x: -100))
            _ = await awaitQuiet { self.transcriptScrollView(in: window)?.bounds.width }
        }
        XCTAssertEqual(widths.count, 2, "The chat went through \(widths) after the drag, not one new width")
        XCTAssertEqual(widths.last ?? 0, chatBefore - 100, accuracy: 1, "The chat did not take the page's room")
        XCTAssertEqual(companionPageWidth(in: window) ?? 0, before + 100, accuracy: 1, "The page did not keep its width")
        let kept = await awaitCondition { self.readingRow(in: window) == reading }
        XCTAssertTrue(kept, "The drag moved the reader from \(reading) to \(readingRow(in: window) ?? "nothing")")
        attachHostedScreenshot(window, name: "duo-inner-landscape-companion-divider-dragged")
    }

    /// TAL-1541: the page's width outlives its views, and a double-tap on the divider halves the arrangement again.
    func testTheCompanionPageKeepsItsWidthUntilTheDividerIsDoubleTapped() async throws {
        let first = try await openChatBesideCompanionDivider()
        let half = try await settledCompanionPageWidth(in: first)
        try await companionPageDivider(in: first).accessibilityIncrement()
        let widened = try await settledCompanionPageWidth(in: first)
        XCTAssertGreaterThan(widened, half + 50, "Incrementing the divider did not widen the page")
        first.isHidden = true

        let window = try await openChatBesideCompanionDivider(resettingWidth: false)
        let restored = await awaitCondition { abs((self.companionPageWidth(in: window) ?? 0) - widened) <= 1 }
        XCTAssertTrue(restored, "A rebuilt chat shows its page \(String(describing: companionPageWidth(in: window))) wide, not \(widened)")
        try await companionPageDivider(in: window).resetWidth()
        let reset = await awaitCondition { abs((self.companionPageWidth(in: window) ?? 0) - half) <= 1 }
        XCTAssertTrue(reset, "A double-tap left the page \(String(describing: companionPageWidth(in: window))) wide, not \(half)")
    }

    /// TAL-1541: VoiceOver steps the page's share by a tenth, never past either pane's narrowest width.
    func testVoiceOverStepsTheCompanionPageWidthWithinTheClamp() async throws {
        let window = try await openChatBesideCompanionDivider()
        let divider = try await companionPageDivider(in: window)
        XCTAssertEqual(divider.accessibilityLabel, "Companion page width")
        XCTAssertTrue(divider.accessibilityTraits.contains(.adjustable))
        func share() -> Double { UserDefaults.standard.object(forKey: CompanionPageDivider.landscapeShareKey) as? Double ?? 0.5 }
        divider.accessibilityIncrement()
        XCTAssertEqual(share(), 0.6, accuracy: 0.001, "An increment widens the page by a tenth")
        divider.accessibilityDecrement()
        divider.accessibilityDecrement()
        XCTAssertEqual(share(), 0.4, accuracy: 0.001, "A decrement narrows the page by a tenth")
        _ = try await settledCompanionPageWidth(in: window)
        let width = window.bounds.width
        for _ in 0..<5 { divider.accessibilityDecrement() }
        XCTAssertEqual(share() * width, RegularSplitLayout.detailMinWidth, accuracy: 1, "The page went under its narrowest width")
        for _ in 0..<10 { divider.accessibilityIncrement() }
        XCTAssertEqual((1 - share()) * width, RegularSplitLayout.detailMinWidth, accuracy: 1, "The chat went under its narrowest width")
    }

    /// The fixture chat at the Duo's inner landscape with its page beside it, at the default width unless the test keeps
    /// the width it set. The test's end forgets the width.
    private func openChatBesideCompanionDivider(resettingWidth: Bool = true) async throws -> UIWindow {
        try requireArrangement()
        for key in [CompanionPageDivider.landscapeShareKey, CompanionPageDivider.bookPoseShareKey] where resettingWidth {
            UserDefaults.standard.removeObject(forKey: key)
            addTeardownBlock { UserDefaults.standard.removeObject(forKey: key) }
        }
        let window = try await openCompanionChat([UITestFixtureEnvironment.companionFocusArgument], size: HostedSize.duoInnerLandscape,
                                                 writes: false)
        let gamma = await companionTitle("Gamma.swift", in: window)
        XCTAssertNotNil(gamma, "The companion page never showed")
        window.endEditing(true)
        return window
    }

    private func companionPageDivider(in window: UIWindow) async throws -> CompanionPageDividerView {
        var divider: CompanionPageDividerView?
        _ = await awaitCondition {
            divider = window.firstView(ofType: CompanionPageDividerView.self)
            return divider != nil
        }
        return try XCTUnwrap(divider, "The companion page has no width divider")
    }

    private func settledCompanionPageWidth(in window: UIWindow) async throws -> CGFloat {
        let width = await awaitQuiet { self.companionPageWidth(in: window) }
        return try XCTUnwrap(width.flatMap { $0 }, "The companion page never settled")
    }

    /// The page's width as laid out: from its divider, centred on its leading edge, to the window's trailing edge.
    private func companionPageWidth(in window: UIWindow) -> CGFloat? {
        guard let divider = window.firstView(ofType: CompanionPageDividerView.self) else { return nil }
        return window.bounds.maxX - divider.convert(divider.bounds, to: window).midX
    }

    func testAFileChosenInTheBrowserHoldsUntilFollowResumes() async throws {
        try requireArrangement()
        let window = try await openCompanionChat(["--ui-test-chat-companion"], size: HostedSize.duoInnerLandscape)
        _ = await companionTitle("Alpha.swift", in: window)
        UITestFixtureURLProtocol.advanceCompanionRun()
        let beta = await companionTitle("Beta.swift", in: window)
        XCTAssertNotNil(beta)

        // Files opens inside the companion page, not as a third column over it. The keyboard the send left up would
        // keep the browser's lower rows out of view.
        window.endEditing(true)
        press(try await filesButton(in: window))
        let search = frame(await element("Search files", in: window))
        XCTAssertGreaterThan(search.minX, window.bounds.width / 3, "Files did not open in the companion page")
        let transcript = await transcriptText("Writing Beta.swift.", in: window)
        XCTAssertNotNil(transcript, "Files covered the chat")
        let gamma = try await requireElement(in: window, "The browser does not list the fixture file") {
            $0.accessibilityLabel?.contains("Gamma.swift") == true
        }
        HostedAccessibility.activate(gamma)
        let pinned = await companionTitle("Gamma.swift", in: window)
        XCTAssertNotNil(pinned, "Choosing a file did not show it")

        UITestFixtureURLProtocol.advanceCompanionRun()
        _ = try await requireElement(in: window, "The run stopped") { $0.accessibilityLabel?.contains("Writing Delta.swift.") == true }
        // The write that streamed Delta decides whether the page follows; read the page once that update has committed.
        commitDisplay(of: window)
        let found1 = await companionTitle("Gamma.swift", in: window, timeout: 0)
        XCTAssertNotNil(found1, "A write moved the pinned page")
        let found2 = await companionTitle("Delta.swift", in: window, timeout: 0)
        XCTAssertNil(found2, "A write moved the pinned page")
        attachHostedScreenshot(window, name: "duo-inner-landscape-companion-pinned")

        let follow = await element("Follow", in: window)
        press(try XCTUnwrap(follow, "The pinned page has no Follow toggle"))
        let followed = await companionTitle("Delta.swift", in: window)
        XCTAssertNotNil(followed, "Follow did not show the agent's latest file")
    }

    func testDuoInnerPortraitShowsOnlyTheChatAndPushesFiles() async throws {
        try requireArrangement()
        let window = try await openCompanionChat(["--ui-test-chat-companion"], size: HostedSize.duoInner)
        // The streamed write that would open the page has shown; read the split once it has committed.
        commitDisplay(of: window)
        let found3 = await companionTitle("Alpha.swift", in: window, timeout: 0)
        XCTAssertNil(found3, "A portrait chat split for its companion page")
        XCTAssertNil(HostedAccessibility.toolbarAction("Companion Page", in: window), "A portrait chat offered a companion page")
        press(try await filesButton(in: window))
        let found4 = await element("Search files", in: window)
        XCTAssertNotNil(found4, "Files did not open")
        let covered = await awaitNoElement(in: window) { $0.accessibilityLabel?.contains("Writing Alpha.swift.") == true }
        XCTAssertTrue(covered, "Files did not push over the chat")
    }

    func testPhoneShowsOnlyTheChat() async throws {
        try requireArrangement()
        let window = try await openCompanionChat(["--ui-test-chat-companion"], size: HostedSize.phone, compact: true)
        // The streamed write that would open the page has shown; read the chat once it has committed.
        commitDisplay(of: window)
        let found5 = await element("Follow", in: window, timeout: 0)
        XCTAssertNil(found5, "A phone chat offered a companion page")
        let found6 = await companionTitle("Alpha.swift", in: window, timeout: 0)
        XCTAssertNil(found6, "A phone chat showed a companion page")
        XCTAssertNil(HostedAccessibility.toolbarAction("Companion Page", in: window), "A phone chat offered a companion page")
    }

    func testPadLandscapeShowsTheCompanionPageBesideTheChat() async throws {
        try requireArrangement()
        let window = try await openCompanionChat(["--ui-test-chat-companion"], size: HostedSize.padLandscape)
        let alpha = frame(await companionTitle("Alpha.swift", in: window))
        let transcript = frame(await transcriptText("Writing Alpha.swift.", in: window))
        XCTAssertFalse(alpha.isEmpty, "The companion page never showed the file")
        XCTAssertLessThanOrEqual(transcript.maxX, alpha.minX + 1, "The companion page overlaps the chat")
        attachHostedScreenshot(window, name: "pad-landscape-companion")
    }

    func testAReopenedChatShowsItsLastFileBeforeAnyStreamEvent() async throws {
        try requireArrangement()
        let window = try await openCompanionChat([UITestFixtureEnvironment.companionFocusArgument], size: HostedSize.duoInnerLandscape, writes: false)
        let gamma = await companionTitle("Gamma.swift", in: window)
        XCTAssertNotNil(gamma, "The session's last file did not show on open")
        attachHostedScreenshot(window, name: "duo-inner-landscape-companion-reopened")

        // The composer takes the keyboard beside the page.
        try await sendFromComposer("Keep going", in: window)
        let sent = await transcriptText("Keep going", in: window)
        XCTAssertNotNil(sent, "Typing beside the companion page did not send")
    }

    /// TAL-1478: the fixture chat's settled turn, with a clipped tool row and two changed files, the page showing the
    /// session's last file.
    private func openSettledCompanionTurn(size: CGSize, display: HostedDuoDisplay? = nil) async throws -> UIWindow {
        let window = try await openCompanionChat(["--ui-test-chat-companion", UITestFixtureEnvironment.companionFocusArgument,
                                                  UITestFixtureEnvironment.companionTurnArgument],
                                                 size: size, writes: false, display: display)
        _ = try await requireElement(in: window, "The settled turn never showed") { $0.accessibilityLabel?.contains("Wrote the demo files.") == true }
        return window
    }

    /// The settled turn's clipped tool row.
    private func openClippedToolRow(in window: UIWindow, beside: Bool = true) async throws {
        let hint = beside ? "Double tap to show details beside the chat." : "Double tap to expand details."
        let row = try await requireElement(in: window, "The settled turn has no ready tool row") {
            $0.accessibilityLabel?.contains("Called a tool, Completed") == true
                && $0.accessibilityHint == hint
                && !$0.accessibilityTraits.contains(.notEnabled)
        }
        XCTAssertTrue(HostedAccessibility.activate(row), "The tool row did not handle activation")
    }

    /// An element labelled `label` on the companion page, right of the chat; a row's label starts with its name.
    private func onPage(_ label: String, in window: UIWindow, timeout: TimeInterval = 10) async -> NSObject? {
        var found: NSObject?
        _ = await awaitCondition(timeout: timeout) {
            found = self.elements(in: window).first {
                ($0.accessibilityLabel == label || $0.accessibilityLabel?.hasPrefix("\(label), ") == true)
                    && $0.accessibilityFrame.minX > window.bounds.width / 3
            }
            return found != nil
        }
        return found
    }

    func testATappedToolCardShowsItsWholeResultOnTheCompanionPage() async throws {
        try requireArrangement()
        let window = try await openSettledCompanionTurn(size: HostedSize.duoInnerLandscape)
        let gamma = await companionTitle("Gamma.swift", in: window)
        XCTAssertNotNil(gamma, "The page did not show the session's last file")

        try await openClippedToolRow(in: window)
        let whole = await onPage("fixture result, in full", in: window)
        XCTAssertNotNil(whole, "The page did not show the tool's whole result")
        let shownBeside = await awaitCondition { self.clippedToolRowValue(in: window) == "Shown beside" }
        XCTAssertTrue(shownBeside, "The card does not read Shown beside")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Show full output"), "The card expanded inline")
        attachHostedScreenshot(window, name: "duo-inner-landscape-companion-tool-result")

        let follow = await drawnBarButton("Follow", in: window)
        press(try XCTUnwrap(follow, "The page offers no Follow"))
        let followed = await companionTitle("Gamma.swift", in: window)
        XCTAssertNotNil(followed, "Follow did not return to the file")
        let left = await awaitNoElement(in: window) { $0.accessibilityLabel == "fixture result, in full" }
        XCTAssertTrue(left, "Follow left the tool result on the page")
    }

    private func clippedToolRowValue(in window: UIWindow) -> String? {
        HostedAccessibility.elements(in: window).first { $0.accessibilityLabel?.contains("Called a tool, Completed") == true }?.accessibilityValue
    }

    func testTheTurnsChangesOpenOnTheCompanionPage() async throws {
        try requireArrangement()
        let window = try await openSettledCompanionTurn(size: HostedSize.duoInnerLandscape)
        HostedAccessibility.activate(try await requireElement(in: window, label: "Open diff", "The turn shows no Changes"))
        let list = await onPage("2 files changed", in: window)
        XCTAssertNotNil(list, "The page did not list the turn's changes")
        XCTAssertNil(window.rootViewController?.presentedViewController, "Changes opened a sheet beside the page")
        attachHostedScreenshot(window, name: "duo-inner-landscape-companion-turn-changes")

        let alpha = await onPage("Alpha.swift", in: window)
        HostedAccessibility.activate(try XCTUnwrap(alpha, "The page lists no Alpha.swift"))
        let diff = await onPage("struct AlphaChanged {}", in: window)
        XCTAssertNotNil(diff, "Alpha.swift's diff did not open on the page")
        attachHostedScreenshot(window, name: "duo-inner-landscape-companion-turn-diff")

        let back = await drawnBarButton("Back", in: window)
        press(try XCTUnwrap(back, "The page offers no Back"))
        let listAgain = await onPage("2 files changed", in: window)
        XCTAssertNotNil(listAgain, "Back did not return to the list")
    }

    func testFoldingKeepsTheCompanionPagesToolResult() async throws {
        try requireArrangement()
        let display = HostedDuoDisplay()
        let window = try await openSettledCompanionTurn(size: HostedSize.duoInnerLandscape, display: display)
        try await openClippedToolRow(in: window)
        let whole = await onPage("fixture result, in full", in: window)
        _ = try XCTUnwrap(whole, "The page did not show the tool's whole result")

        foldDuo(window, display: display, inner: HostedSize.duoInnerLandscape, closed: true)
        foldDuo(window, display: display, inner: HostedSize.duoInnerLandscape, closed: false)
        let restored = await onPage("fixture result, in full", in: window)
        XCTAssertNotNil(restored, "Reopening the Duo lost the page's tool result")
    }

    /// The page's tool result opens its file as the transcript's would: on the page.
    func testAFileInTheCompanionPagesToolResultOpensOnThePage() async throws {
        try requireArrangement()
        let window = try await openSettledCompanionTurn(size: HostedSize.duoInnerLandscape)
        try await openClippedToolRow(in: window)
        let open = try await requireElement(in: window, "The page's result offers no way to open its file") {
            $0.accessibilityLabel?.hasPrefix("Open Sources/Demo/Beta.swift") == true && $0.accessibilityFrame.minX > window.bounds.width / 3
        }
        HostedAccessibility.activate(open)
        let beta = await companionTitle("Beta.swift", in: window)
        XCTAssertNotNil(beta, "Opening the result's file did not show it on the page")
    }

    /// Portrait has no page beside the chat: the card opens inline and Changes opens its sheet, as on a phone.
    func testDuoInnerPortraitOpensToolDetailsInlineAndChangesInASheet() async throws {
        try requireArrangement()
        let window = try await openSettledCompanionTurn(size: HostedSize.duoInner)
        try await openClippedToolRow(in: window, beside: false)
        _ = try await requireElement(in: window, label: "Show full output", "The card did not expand inline")

        HostedAccessibility.activate(try await requireElement(in: window, label: "Open diff", "The turn shows no Changes"))
        let sheet = await presentedController(in: window)
        XCTAssertNotNil(sheet, "Changes did not open its sheet")
    }
}



/// The row's owner passes a fresh server summary after reconciliation, as the list does.
private struct ObservedSessionRow: View {
    let viewModel: SessionListViewModel
    let actions: SessionListRowActions
    var body: some View {
        if let session = viewModel.sessions.first {
            SessionInteractiveRow(viewModel: viewModel, session: session, selectedSessionID: nil, actions: actions)
        }
    }
}

/// TAL-1195: what the Chats list says about its saved rows when a reload fails. Only a failure that shows the device has
/// no network says Offline; one cut off by backgrounding, or a server that is down, says so instead, and the next answer
/// clears it.
extension SessionListHostedTests {
    func testAReloadCutOffByBackgroundingIsNotShownAsOffline() async throws {
        let fixture = try FixtureApp(for: self)
        let scene = HostedScenePhase()
        let window = try hostWindow(ScenePhasedSessionList(fixture: fixture, scene: scene))
        try await openSidebar(in: window)
        let listed = await awaitElement(in: window, where: isFixtureRow)
        let row = try XCTUnwrap(listed, "Missing deterministic session fixture")
        await awaitInitialLoad(scene)

        holdSessionList(true)
        try await openChat(row, in: window)
        try await openSidebar(in: window)
        let reloading = await awaitHeldSessionList()
        XCTAssertTrue(reloading, "Returning to the list started no reload")

        // The reload is still in flight when the App leaves the foreground, and the suspended connection drops.
        scene.phase = .background
        settle()
        UITestFixtureURLProtocol.sessionListFailures.withLock { $0 = [.transport(.networkConnectionLost)] }
        fixture.releaseHeldLoads()
        let fellBack = await awaitElement(in: window, where: isCachedDataNotice)
        XCTAssertNotNil(fellBack, "The dropped reload did not fall back to the saved rows")

        scene.phase = .active
        let returned = await awaitHeldSessionList()
        XCTAssertTrue(returned, "Returning to the foreground started no list reload")
        let found = await awaitElement(in: window, where: isCachedDataNotice)
        let notice = try XCTUnwrap(found?.accessibilityLabel, "No saved-rows notice. Elements: \(HostedAccessibility.labels(in: window))")
        attachHostedScreenshot(window, name: "dropped-reload-on-return")
        XCTAssertFalse(notice.contains("Offline"), "A dropped connection is not a lost network: \(notice)")
        XCTAssertTrue(notice.hasPrefix("Reconnecting"), notice)
        XCTAssertNotNil(HostedAccessibility.elements(in: window).first(where: isFixtureRow), "The saved rows left the list")
        XCTAssertEqual(isSelectChatsEnabled(in: window), false, "Saved rows must keep their action gates")

        holdSessionList(false)
        fixture.releaseHeldLoads()
        let live = await awaitCondition { self.isSelectChatsEnabled(in: window) == true }
        XCTAssertTrue(live, "The server's answer did not end the saved-rows mode")
    }

    func testReturningFromAChatWhileTheListReloadsMakesNoOfflineClaim() async throws {
        let fixture = try FixtureApp(for: self)
        let scene = HostedScenePhase()
        let window = try hostWindow(ScenePhasedSessionList(fixture: fixture, scene: scene))
        try await openSidebar(in: window)
        let listed = await awaitElement(in: window, where: isFixtureRow)
        let row = try XCTUnwrap(listed, "Missing deterministic session fixture")
        await awaitInitialLoad(scene)

        // A plain return: the reload is held, and a pending reload says nothing about the connection.
        holdSessionList(true)
        try await openChat(row, in: window)
        try await openSidebar(in: window)
        let reloading = await awaitHeldSessionList()
        XCTAssertTrue(reloading, "Returning to the list started no reload")
        XCTAssertNotNil(HostedAccessibility.elements(in: window).first(where: isFixtureRow), "The rows left during the reload")
        XCTAssertFalse(HostedAccessibility.elements(in: window).contains(where: isCachedDataNotice), "\(HostedAccessibility.labels(in: window))")

        // That reload answers 503 while a chat covers the list; the return shows the server's state, not Offline.
        let reopened = await awaitElement(in: window, where: isFixtureRow)
        try await openChat(try XCTUnwrap(reopened), in: window)
        UITestFixtureURLProtocol.sessionListFailures.withLock { $0 = [.status(503)] }
        fixture.releaseHeldLoads()
        try await openSidebar(in: window)
        let returned = await awaitHeldSessionList()
        XCTAssertTrue(returned, "Returning to the list started no reload")
        let found = await awaitElement(in: window, where: isCachedDataNotice)
        let notice = try XCTUnwrap(found?.accessibilityLabel, "No saved-rows notice. Elements: \(HostedAccessibility.labels(in: window))")
        attachHostedScreenshot(window, name: "server-unavailable-on-return")
        XCTAssertFalse(notice.contains("Offline"), "A 503 is not a lost network: \(notice)")
        XCTAssertTrue(notice.hasPrefix("Server unavailable"), notice)
        XCTAssertNotNil(HostedAccessibility.elements(in: window).first(where: isFixtureRow), "The saved rows left the list")
        XCTAssertEqual(isSelectChatsEnabled(in: window), false, "Saved rows must keep their action gates")

        holdSessionList(false)
        fixture.releaseHeldLoads()
        let live = await awaitCondition { self.isSelectChatsEnabled(in: window) == true }
        XCTAssertTrue(live, "The server's answer did not end the saved-rows mode")
    }

    /// Each reason reads its own notice at phone width, and only a lost network says Offline.
    func testCachedDataBannerReadsEachReason() throws {
        let notices: [(CacheFallbackReason, String)] = [
            (.offline, "Offline - viewing cached version"),
            (.serverUnreachable, "Server unreachable - cached version"),
            (.serverUnavailable, "Server unavailable - cached version"),
            (.connectionInterrupted, "Reconnecting - cached version"),
        ]
        for (reason, title) in notices {
            let window = try hostWindow(CachedDataBanner(reason: reason).frame(width: HostedSize.phone.width).fixedSize(horizontal: false, vertical: true))
            XCTAssertEqual(HostedAccessibility.labels(in: window), [title], "\(reason)")
            attachHostedScreenshot(window, name: "cached-data-banner-\(reason)")
        }
    }

    /// The Duo propped like a tent: the running chats become run cards with Stop, the waiting one says it needs you, the
    /// idle ones keep their list rows, and Stop shows the run stopped before the server answers (TAL-1460). The hinge is the
    /// fixture's; no hinge API runs in tests.
    func testTentPoseShowsRunCardsAndStopsARunAtOnce() async throws {
        let titles = UITestFixtureURLProtocol.monitorSessionTitles
        let (fixture, window) = try await hostRunMonitorList(
            [UITestFixtureEnvironment.tentHingeArgument, UITestFixtureEnvironment.holdChatCancelArgument],
            size: HostedSize.duoOuterLandscape,
            verticalSizeClass: .compact
        )
        let firstCard = try await requireElement(in: window, "The first running chat shows no run card") { self.isRunCard($0, titled: titles[0]) }
        let secondCard = try await requireElement(in: window, "The second running chat shows no run card") { self.isRunCard($0, titled: titles[1]) }
        attachHostedScreenshot(window, name: "tent-run-monitor")
        XCTAssertTrue(firstCard.accessibilityLabel?.hasPrefix("\(titles[0]), Working, running for 1 minute") == true, firstCard.accessibilityLabel ?? "")
        XCTAssertTrue(secondCard.accessibilityLabel?.hasPrefix("\(titles[1]), Working, running for 2 minutes") == true, secondCard.accessibilityLabel ?? "")
        // Accessibility coordinate conversion can place an exact boundary one representable value below its size.
        XCTAssertGreaterThanOrEqual(firstCard.accessibilityFrame.height.nextUp, 150, "A run card reads from arm's length")
        let stops = HostedAccessibility.elements(in: window).filter { HostedAccessibility.identifier(of: $0) == "session-run-stop" }
        XCTAssertEqual(stops.map(\.accessibilityLabel), ["Stop", "Stop"], "Each running card offers Stop")
        let firstStop = try XCTUnwrap(stops.first { firstCard.accessibilityFrame.minY...firstCard.accessibilityFrame.maxY ~= $0.accessibilityFrame.midY })

        HostedAccessibility.activate(firstStop)
        let held = await awaitCondition {
            UITestFixtureHold.shared.pendingRequests.contains {
                $0.url?.path == "/api/chat/cancel" && $0.url?.query?.contains(UITestFixtureURLProtocol.monitorStreamID(1)) == true
            }
        }
        XCTAssertTrue(held, "Stop sent no stop request for the first card's run")
        let cardGone = await awaitNoElement(in: window) { self.isRunCard($0, titled: titles[0]) }
        XCTAssertTrue(cardGone, "The stopped chat must leave its run card before the server answers: " + HostedAccessibility.elements(in: window).filter { self.isRunCard($0, titled: titles[0]) }.map { "\($0.accessibilityLabel ?? "nil") / \(HostedAccessibility.identifier(of: $0) ?? "nil")" }.joined(separator: "; "))
        XCTAssertEqual(UITestFixtureHold.shared.pendingCount, 1, "The stop request is still unanswered")
        attachHostedScreenshot(window, name: "tent-run-monitor-stopped")

        fixture.releaseHeldLoads()
        // The server lists it with the idle chats again.
        _ = try await scrollList(in: window, toFind: "The stopped chat did not return to its list row") {
            $0.accessibilityLabel?.hasPrefix(titles[0]) == true && HostedAccessibility.identifier(of: $0) != "session-run-card"
        }
        window.firstView(ofType: UICollectionView.self).map { $0.setContentOffset(CGPoint(x: 0, y: -$0.adjustedContentInset.top), animated: false) }

        let waiting = try await scrollList(in: window, toFind: "The waiting chat shows no run card") { self.isRunCard($0, titled: titles[2]) }
        XCTAssertTrue(waiting.accessibilityLabel?.hasPrefix("\(titles[2]), Needs approval, running for 3 minutes") == true, waiting.accessibilityLabel ?? "")
        XCTAssertTrue(waiting.accessibilityLabel?.hasSuffix(", Needs you") == true, waiting.accessibilityLabel ?? "")
        let idle = try await scrollList(in: window, toFind: "The idle chat lost its list row") {
            $0.accessibilityLabel?.hasPrefix(self.sessionTitle) == true && HostedAccessibility.identifier(of: $0) != "session-run-card"
        }
        XCTAssertLessThan(idle.accessibilityFrame.height, 150)
        attachHostedScreenshot(window, name: "tent-run-monitor-idle-rows")
    }

    /// Without the tent pose the running chats keep their list rows (TAL-1460).
    func testRunningChatsKeepListRowsWithoutTheTentHinge() async throws {
        let (_, window) = try await hostRunMonitorList([], size: HostedSize.duoOuterLandscape, verticalSizeClass: .compact)
        try await assertRunningChatsKeepListRows(in: window)
    }

    /// The outer display in portrait never shows run cards, whatever the hinge says (TAL-1460).
    func testDuoOuterPortraitKeepsListRowsWithTheHingePartlyOpen() async throws {
        let (_, window) = try await hostRunMonitorList([UITestFixtureEnvironment.tentHingeArgument], size: HostedSize.duoOuter, verticalSizeClass: .regular)
        try await assertRunningChatsKeepListRows(in: window)
    }

    private func hostRunMonitorList(
        _ scenario: [String],
        size: CGSize,
        verticalSizeClass: UIUserInterfaceSizeClass
    ) async throws -> (FixtureApp, UIWindow) {
        let fixture = try FixtureApp([UITestFixtureEnvironment.runMonitorArgument] + scenario, for: self)
        let window = try hostWindow(fixture.sessionList(), size: size) {
            $0.horizontalSizeClass = .compact
            $0.verticalSizeClass = verticalSizeClass
        }
        try await openSidebar(in: window)
        if scenario.contains(UITestFixtureEnvironment.tentHingeArgument), verticalSizeClass == .compact {
            _ = try await scrollList(in: window, toFind: "The run monitor's first card never became visible") {
                self.isRunCard($0, titled: UITestFixtureURLProtocol.monitorSessionTitles[0])
            }
        }
        return (fixture, window)
    }

    private func assertRunningChatsKeepListRows(in window: UIWindow, file: StaticString = #filePath, line: UInt = #line) async throws {
        let title = UITestFixtureURLProtocol.monitorSessionTitles[0]
        _ = try await requireElement(in: window, "The running chat lost its list row", file: file, line: line) {
            $0.accessibilityLabel?.hasPrefix("\(title), Streaming") == true
        }
        let monitorElements = HostedAccessibility.elements(in: window).filter {
            ["session-run-card", "session-run-stop"].contains(HostedAccessibility.identifier(of: $0))
        }
        XCTAssertTrue(monitorElements.isEmpty, "Run cards showed outside the tent pose", file: file, line: line)
    }

    private func isRunCard(_ element: NSObject, titled title: String) -> Bool {
        HostedAccessibility.identifier(of: element) == "session-run-card" && element.accessibilityLabel?.hasPrefix("\(title), ") == true
    }

    /// Scrolls the list a screen at a time until `match` is on screen: the list builds only the rows near the screen.
    private func scrollList(in window: UIWindow, toFind message: String, where rawMatch: @escaping (NSObject) -> Bool) async throws -> NSObject {
        let list = try XCTUnwrap(window.firstView(ofType: UICollectionView.self), "No list")
        let match = { (element: NSObject) in rawMatch(element) && window.bounds.contains(element.accessibilityFrame) }
        for _ in 0..<8 {
            if let found = await awaitElement(in: window, timeout: 1, where: match) { return found }
            let maxY = max(0, list.contentSize.height - list.bounds.height + list.adjustedContentInset.bottom)
            list.setContentOffset(CGPoint(x: 0, y: min(maxY, list.contentOffset.y + list.bounds.height * 0.6)), animated: false)
            settle()
        }
        return try XCTUnwrap(HostedAccessibility.elements(in: window).first(where: match), message)
    }

    /// Select Chats is off while the list shows saved rows. A removed list row can linger in the accessibility tree, so
    /// this live control, not the notice's absence, shows that the list is the server's again.
    private func isSelectChatsEnabled(in window: UIWindow) -> Bool? {
        let rows = HostedAccessibility.elements(in: window).filter(isFixtureRow)
        guard !rows.isEmpty else { return nil }
        return rows.contains { $0.accessibilityCustomActions?.contains { $0.name == "Select Chats…" } == true }
    }

    private func isCachedDataNotice(_ element: NSObject) -> Bool {
        element.accessibilityLabel?.contains("cached version") == true
    }

    private func holdSessionList(_ holds: Bool) {
        FixtureLaunchArguments.scenario.removeAll { $0 == UITestFixtureEnvironment.holdSessionListArgument }
        if holds { FixtureLaunchArguments.scenario.append(UITestFixtureEnvironment.holdSessionListArgument) }
    }

    private func awaitHeldSessionList(timeout: TimeInterval = 10) async -> Bool {
        await awaitCondition(timeout: timeout) {
            UITestFixtureHold.shared.pendingRequests.contains { $0.url?.path == "/api/sessions" }
        }
    }

    /// Returns to the foreground until the return reloads the list at once, which it does only once the list's first
    /// load has finished; before that, the restarted automatic refresh waits out its interval.
    private func awaitInitialLoad(_ scene: HostedScenePhase) async {
        func answeredLists() -> Int {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == "/api/sessions" }.count }
        }
        let deadline = Date().addingTimeInterval(35)
        while Date() < deadline {
            let answered = answeredLists()
            scene.phase = .inactive
            settle()
            scene.phase = .active
            if await awaitCondition(timeout: 1, { answeredLists() > answered }) { return }
        }
        XCTFail("The list's first load never finished")
    }

    private func openChat(_ row: NSObject, in window: UIWindow) async throws {
        let current = try await requireElement(in: window) {
            self.isFixtureRow($0) && $0.accessibilityTraits.contains(.button)
        }
        XCTAssertTrue(HostedAccessibility.activate(current), "The current row did not open")
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
    }

}

/// The scene phase a hosted test moves, standing in for the App leaving the foreground and returning (TAL-1195).
@MainActor
@Observable
private final class HostedScenePhase {
    var phase: ScenePhase = .active
}

private struct ScenePhasedSessionList: View {
    let fixture: FixtureApp
    let scene: HostedScenePhase

    var body: some View {
        fixture.sessionList(scenePhase: scene.phase)
    }
}

@MainActor
private extension XCTestCase {
    var fixtureRowActions: SessionListRowActions {
        SessionListRowActions(retryLoad: {}, open: { _, _ in }, togglePinned: { _ in }, archive: { _ in }, delete: { _ in }, rename: { _ in }, duplicate: { _ in }, move: { _, _ in }, createProject: { _ in }, refreshProjects: {}, export: { _, _ in }, stopRun: { _ in })
    }

    func titleMenu(in window: UIWindow) -> UIMenu? {
        HostedAccessibility.titleMenuController(in: window)?.navigationItem.titleMenuProvider?([])
    }

    func actions(in menu: UIMenu) -> [UIAction] {
        HostedAccessibility.menuActions(in: menu)
    }

    func openChat(_ fixture: FixtureApp, size: CGSize, chats: ChatViewModelCache? = nil) async throws -> UIWindow {
        let window = try hostWindow(fixture.sessionList(chats: chats), size: size)
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
        })
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        let ready = await awaitCondition { self.titleMenu(in: window) != nil }
        XCTAssertTrue(ready, "The open chat has no title menu")
        return window
    }
}

/// The session actions a list row and an open chat's title menu share: swipe placements, archive, delete, forks. Its
/// own class so the shards can balance it apart from the rest of the session list (TAL-1891).
@MainActor
final class SessionActionsHostedTests: XCTestCase {
    private let sessionTitle = UITestFixtureURLProtocol.sessionTitle

    func testChatMenuOmitsFindOnOlderServers() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try await openChat(fixture, size: HostedSize.phone)
        let readHealth = await awaitCondition {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.contains("/health") }
        }
        XCTAssertTrue(readHealth, "The App must read the server capability")
        let menu = try XCTUnwrap(titleMenu(in: window))
        XCTAssertFalse(actions(in: menu).contains { $0.title == "Find in Chat" })
    }

    func testFindStepsThroughFixtureMatchesAndRestoresTheReader() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.sessionFindArgument], for: self)
        let window = try await openChat(fixture, size: HostedSize.phone)
        let scroll = try XCTUnwrap(mountedTranscriptScrollView(in: window))
        let coordinator = try XCTUnwrap(window.firstView(ofType: ChatScrollObserver.ObserverView.self)?.coordinator)
        let controller = try XCTUnwrap(coordinator.scrollPositionController)
        let ready = await awaitCondition { controller.isIdle }
        XCTAssertTrue(ready)
        coordinator.onFollowEvent(.userScrollBegin)
        scroll.contentOffset.y -= scroll.bounds.height / 2
        coordinator.onFollowEvent(.userScrollEnd(isAtBottom: false))
        _ = try await requireElement(in: window, label: "Scroll to latest message",
                                     "The transcript must show that the reader left the latest message")
        attachHostedScreenshot(window, name: "chat-find-before")
        let settled = await awaitCondition { controller.isIdle && controller.readingBookmark?.atBottom == false }
        let before = try XCTUnwrap(settled ? controller.readingBookmark : nil,
                                   "The reader must settle away from the latest message before Find opens")

        try await searchFindFixture(in: window)
        try await requireVisibleFindText("Where is the café?", in: window)

        let next = try await requireElement(in: window, label: "Next Match")
        XCTAssertTrue(HostedAccessibility.activate(next))
        _ = try await requireElement(in: window, label: "2 of 3")
        try await requireVisibleFindText("The CAFÉ is on Main Street", in: window)
        _ = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "chat-find-highlight" }
        attachHostedScreenshot(window, name: "chat-find-next")

        let previous = try await requireElement(in: window, label: "Previous Match")
        XCTAssertTrue(HostedAccessibility.activate(previous))
        _ = try await requireElement(in: window, label: "1 of 3")
        try await requireVisibleFindText("Where is the café?", in: window)

        let done = try await requireElement(in: window, label: "Done")
        XCTAssertTrue(HostedAccessibility.activate(done))
        let restored = await awaitCondition {
            guard controller.isIdle, let bookmark = controller.readingBookmark else { return false }
            return bookmark.id == before.id && abs(bookmark.offset - before.offset) < 2
        }
        XCTAssertTrue(restored, "Closing Find must restore \(before). The scroll controller reported \(String(describing: controller.readingBookmark)).")
        XCTAssertNil(HostedAccessibility.element(in: window, identifier: "chat-find-highlight"))
        attachHostedScreenshot(window, name: "chat-find-restored")
    }

    func testFindScrollsTheSelectedBlockIntoViewInALongReply() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.sessionFindArgument,
                                      UITestFixtureEnvironment.sessionFindLongAnswerArgument], for: self)
        let window = try await openChat(fixture, size: HostedSize.phone)
        let query = try await searchFindFixture(in: window)
        let next = try await requireElement(in: window, label: "Next Match")
        XCTAssertTrue(HostedAccessibility.activate(next))
        _ = try await requireElement(in: window, label: "2 of 3")
        _ = try await requireElement(in: window, "The highlighted answer must be visible above Find") {
            let frame = window.convert($0.accessibilityFrame, from: window.screen.coordinateSpace)
            return $0.accessibilityLabel?.hasPrefix("The CAFÉ is on Main Street") == true
                && frame.minY >= 0 && frame.maxY < query.convert(query.bounds, to: window).minY
        }
        attachHostedScreenshot(window, name: "chat-find-long-answer")
    }

    func testFindGalleryPhoneLight() async throws { try await renderFind("phone-light") }
    func testFindGalleryPhoneDark() async throws { try await renderFind("phone-dark") }
    func testFindGalleryAccessibility() async throws { try await renderFind("phone-ax5") }
    func testFindGalleryDuoOuter() async throws { try await renderFind("duo-outer") }
    func testFindGalleryDuoInner() async throws { try await renderFind("duo-inner") }

    private func renderFind(_ name: String) async throws {
        let variant = try XCTUnwrap(HostedVariant.gallery.first { $0.name == name })
        let fixture = try FixtureApp([UITestFixtureEnvironment.sessionFindArgument], for: self)
        fixture.pendingSessionID = UITestFixtureURLProtocol.sessionID
        try await renderHostedPage("chat-find", variants: [variant]) {
            fixture.sessionList()
        } inspect: { window, _ in
            _ = try await requireElement(in: window, label: "Link preview for example.invalid")
            let query = try await searchFindFixture(in: window)
            let done = try await requireElement(in: window, label: "Done")
            let button = window.convert(done.accessibilityFrame, from: window.screen.coordinateSpace)
            XCTAssertTrue(window.bounds.contains(button), "The Find controls must fit this layout")
            _ = try await requireElement(in: window, "The Find bar must leave the match visible above it") {
                let match = window.convert($0.accessibilityFrame, from: window.screen.coordinateSpace)
                return $0.accessibilityLabel == "Where is the café?"
                    && match.maxY < query.convert(query.bounds, to: window).minY
            }
        }
    }

    @discardableResult
    private func searchFindFixture(in window: UIWindow) async throws -> UITextField {
        try await openFind(in: window)
        let focused = await awaitCondition {
            window.firstView(ofType: UITextField.self, where: { $0.isFirstResponder }) != nil
        }
        XCTAssertTrue(focused, "The Find field must take focus when it opens")
        let field = try XCTUnwrap(window.firstView(ofType: UITextField.self, where: { $0.isFirstResponder }))
        field.insertText("cafe")
        _ = try await requireElement(in: window, label: "1 of 3")
        return field
    }

    private func requireVisibleFindText(_ prefix: String, in window: UIWindow) async throws {
        _ = try await requireElement(in: window, "The selected match must scroll into view") {
            $0.accessibilityLabel?.hasPrefix(prefix) == true
                && window.bounds.contains(CGPoint(x: $0.accessibilityFrame.midX, y: $0.accessibilityFrame.midY))
        }
    }

    private func openFind(in window: UIWindow) async throws {
        var findAction: UIAction?
        let ready = await awaitCondition {
            findAction = self.titleMenu(in: window).flatMap { self.actions(in: $0).first { $0.title == "Find in Chat" } }
            return findAction != nil
        }
        XCTAssertTrue(ready, "The chat's title menu must offer Find in Chat when the server supports it")
        XCTAssertTrue(HostedAccessibility.activate(try XCTUnwrap(findAction)))
        _ = try await requireElement(in: window, label: "Find in Chat")
    }

    func testSwipePlacementsFilterTheSharedMenu() async throws {
        let fixture = try FixtureApp(for: self)
        let model = SessionListViewModel(server: UITestFixtureEnvironment.serverURL, client: fixture.client)
        let row = SessionInteractiveRow(viewModel: model, session: try await fixture.session(), selectedSessionID: nil, actions: fixtureRowActions)
        var titles: [[String]] = []
        for placement in [SessionRowContextMenu.Placement.menu, .leadingSwipe, .trailingSwipe] {
            let window = try hostWindow(NavigationStack {
                Color.clear.navigationTitle("Fixture")
                    .toolbarTitleMenu { row.sessionActions(placement: placement) }
            })
            let ready = await awaitCondition { self.titleMenu(in: window) != nil }
            XCTAssertTrue(ready)
            let menuActions = actions(in: try XCTUnwrap(titleMenu(in: window)))
            titles.append(menuActions.map(\.title))
            if let delete = menuActions.first(where: { $0.title == "Delete" }) {
                XCTAssertEqual(delete.attributes.contains(.destructive), placement == .menu)
            }
            window.isHidden = true
            window.rootViewController = nil
        }
        XCTAssertEqual(titles[1], ["Pin"])
        XCTAssertEqual(titles[2], ["Archive", "Delete"])
        XCTAssertTrue(Set(titles[1] + titles[2]).isSubset(of: Set(titles[0])))
    }

    func testChatTitleAndRowContextContentExposeIdenticalActions() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try await openChat(fixture, size: HostedSize.phone)
        let chatTitles = actions(in: try XCTUnwrap(titleMenu(in: window))).map(\.title)
        XCTAssertFalse(chatTitles.isEmpty)
        let model = SessionListViewModel(server: UITestFixtureEnvironment.serverURL, client: fixture.client)
        _ = await model.load()
        await model.loadProjects()
        let row = SessionInteractiveRow(viewModel: model, session: try await fixture.session(), selectedSessionID: nil, actions: fixtureRowActions)
        // Project the real row contextMenu call site, including its row-only Select prefix.
        // contextMenuContent composes sessionActions(placement: .menu), exactly as the chat does.
        let rowWindow = try hostWindow(NavigationStack {
            Color.clear.navigationTitle("Fixture")
                .toolbarTitleMenu { row.contextMenuContent(includesSelection: true) }
        })
        let ready = await awaitCondition { self.titleMenu(in: rowWindow) != nil }
        XCTAssertTrue(ready)
        let rowMenu = try XCTUnwrap(titleMenu(in: rowWindow))
        let rowTitles = actions(in: rowMenu).map(\.title)
        XCTAssertEqual(rowTitles.first, "Select Chats…")
        XCTAssertEqual(chatTitles, Array(rowTitles.dropFirst()))
    }

    func testArchiveImmediatelyReplacesTheOpenChatOnPhone() async throws {
        try await assertRemovalReplacesTheOpenChat("Archive", size: HostedSize.phone)
    }

    func testDeleteImmediatelyReplacesTheOpenChatOnPhone() async throws {
        try await assertRemovalReplacesTheOpenChat("Delete", size: HostedSize.phone)
    }

    func testArchiveImmediatelyReplacesTheOpenChatAtRegularWidth() async throws {
        try await assertRemovalReplacesTheOpenChat("Archive", size: HostedSize.duoInnerLandscape)
    }

    func testDeleteImmediatelyReplacesTheOpenChatAtRegularWidth() async throws {
        try await assertRemovalReplacesTheOpenChat("Delete", size: HostedSize.duoInnerLandscape)
    }

    private func assertRemovalReplacesTheOpenChat(_ title: String, size: CGSize) async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.holdSessionRemovalArgument], for: self)
        let window = try await openChat(fixture, size: size)
        let action = try XCTUnwrap(actions(in: try XCTUnwrap(titleMenu(in: window))).first { $0.title == title })
        HostedAccessibility.activate(action)
        if title == "Delete" {
            let presented = await presentedAlert(in: window)
            let alert = try XCTUnwrap(presented)
            await tapAlert("Delete", in: alert)
        }
        _ = try await requireElement(in: window, label: "Send", "The removal left no New Chat composer")
        let removed = await awaitNoElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        XCTAssertTrue(removed, "The open chat waited for the server's \(title) response")
        XCTAssertNil(titleMenu(in: window), "An idle New Chat offers session actions")
        if size == HostedSize.duoInnerLandscape {
            let split = try XCTUnwrap(HostedAccessibility.splitViewController(under: window.rootViewController))
            let columnVisible = await awaitCondition { split.displayMode == .oneBesideSecondary }
            XCTAssertTrue(columnVisible, "Removal hid the column beside New Chat")
            let primary = try XCTUnwrap(split.viewController(for: .primary))
            let detail = try XCTUnwrap(split.viewController(for: .secondary))
            XCTAssertTrue(primary.view.window === window)
            XCTAssertTrue(detail.view.window === window)
            XCTAssertLessThanOrEqual(primary.view.convert(primary.view.bounds, to: window).maxX,
                                     detail.view.convert(detail.view.bounds, to: window).minX + 1)
        }
        await releaseHeldRequest(of: fixture)
        let answered = await awaitCondition { UITestFixtureURLProtocol.answeredPaths.withLock { $0.contains(title == "Archive" ? "/api/session/archive" : "/api/session/delete") } }
        XCTAssertTrue(answered)
        window.isHidden = true
        window.rootViewController = nil
    }

    func testLocallyPushedForkMenuTargetsTheForkAndHeldRemovalReturnsToItsParent() async throws {
        try await assertLocallyPushedForkRemoval(holdsRemoval: true, refusesRemoval: false)
    }

    func testLocallyPushedForkReturnsWhenTheServerRefusesItsRemoval() async throws {
        try await assertLocallyPushedForkRemoval(holdsRemoval: true, refusesRemoval: true)
    }

    func testLocallyPushedForkMenuTargetsTheForkAndRemovalReturnsToItsParent() async throws {
        try await assertLocallyPushedForkRemoval(holdsRemoval: false, refusesRemoval: false)
    }

    private func assertLocallyPushedForkRemoval(holdsRemoval: Bool, refusesRemoval: Bool) async throws {
        var scenario = [UITestFixtureEnvironment.forkSessionArgument]
        if holdsRemoval { scenario.append(UITestFixtureEnvironment.holdSessionRemovalArgument) }
        if refusesRemoval { scenario.append(UITestFixtureEnvironment.refuseSessionRemovalArgument) }
        let fixture = try FixtureApp(scenario, for: self)
        let window = try await openChat(fixture, size: HostedSize.phone)
        let listed = try await fixture.client.sessions().sessions ?? []
        XCTAssertFalse(listed.contains { $0.sessionId == UITestFixtureURLProtocol.forkSessionID },
                       "A fresh branch must not already be listed")
        try await sendFromComposer("/branch", in: window)
        _ = try await requireElement(in: window, label: "Fork fixture reply")
        let ready = await awaitCondition {
            self.titleMenu(in: window)?.children.contains { ($0 as? UIMenu)?.title == "Full Title" } == true
        }
        XCTAssertTrue(ready)
        let menu = try XCTUnwrap(titleMenu(in: window))
        let copyLink = try XCTUnwrap(actions(in: menu).first { $0.title == "Copy Deeplink" })
        let copied = recordCopies()
        XCTAssertTrue(HostedAccessibility.activate(copyLink))
        XCTAssertTrue(copied.last?.contains(UITestFixtureURLProtocol.forkSessionID) == true,
                      "The fork's title menu still targets the parent")

        // A busy main run loop lets an immediate response settle between SwiftUI frames.
        let load = Timer.scheduledTimer(withTimeInterval: 0.005, repeats: true) { _ in
            Thread.sleep(forTimeInterval: 0.01)
        }
        defer { load.invalidate() }
        let archive = try XCTUnwrap(actions(in: menu).first { $0.title == "Archive" })
        XCTAssertTrue(HostedAccessibility.activate(archive))
        let popped = await awaitNoElement(in: window) { $0.accessibilityLabel == "Fork fixture reply" }
        XCTAssertTrue(popped, "Removing a local fork must pop it before the response")
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        if !holdsRemoval { attachHostedScreenshot(window, name: "fork-archive-after") }
        if holdsRemoval {
            let held = await awaitCondition {
                UITestFixtureHold.shared.pendingRequests.contains { $0.url?.path == "/api/session/archive" }
            }
            XCTAssertTrue(held, "Release only after the removal request has reached the held response")
            XCTAssertFalse(UITestFixtureURLProtocol.answeredPaths.withLock { $0.contains("/api/session/archive") })
        }
        fixture.releaseHeldLoads()
        if refusesRemoval {
            _ = try await requireElement(in: window, label: "Fork fixture reply")
        } else {
            let answered = await awaitCondition {
                UITestFixtureURLProtocol.answeredPaths.withLock { $0.contains("/api/session/archive") }
            }
            XCTAssertTrue(answered)
            XCTAssertNil(HostedAccessibility.element(in: window, label: "Fork fixture reply"))
        }
        window.isHidden = true
        window.rootViewController = nil
    }

    func testSidebarRemovalOfTheParentKeepsItsDisplayedFork() async throws {
        try await assertSidebarRemovalKeepsTheFork(refused: false)
    }

    func testRefusedSidebarRemovalOfTheParentKeepsItsDisplayedFork() async throws {
        try await assertSidebarRemovalKeepsTheFork(refused: true)
    }

    private func assertSidebarRemovalKeepsTheFork(refused: Bool) async throws {
        var scenario = [UITestFixtureEnvironment.forkSessionArgument, UITestFixtureEnvironment.holdSessionRemovalArgument]
        if refused { scenario.append(UITestFixtureEnvironment.refuseSessionRemovalArgument) }
        let fixture = try FixtureApp(scenario, for: self)
        let chats = ChatViewModelCache()
        let window = try await openChat(fixture, size: HostedSize.duoInnerLandscape, chats: chats)
        let summary = try await fixture.session()
        func retainedParent() -> RetainedChat {
            chats.chat(for: summary, server: UITestFixtureEnvironment.serverURL) {
                XCTFail("The mounted parent's view model was created again")
                return ChatView.makeViewModel(session: summary, server: UITestFixtureEnvironment.serverURL)
            }
        }
        let retained = retainedParent()
        XCTAssertEqual(chats.count, 1)
        try await sendFromComposer("/branch", in: window)
        _ = try await requireElement(in: window, label: "Fork fixture reply")
        try await openSidebar(in: window)
        let parent = try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
                && $0.accessibilityCustomActions?.contains { $0.name == "Archive" } == true
        }
        let archive = try XCTUnwrap(parent.accessibilityCustomActions?.first { $0.name == "Archive" })
        XCTAssertTrue(archive.actionHandler?(archive) ?? false)
        let held = await awaitCondition { UITestFixtureHold.shared.pendingCount > 0 }
        XCTAssertTrue(held)
        _ = try await requireElement(in: window, label: "Fork fixture reply")
        XCTAssertEqual(chats.count, 1, "Removing a parent under its fork must not create another retained chat")
        XCTAssertTrue(retainedParent() === retained, "The fork still depends on its mounted parent's retained chat")
        fixture.releaseHeldLoads()
        let answered = await awaitCondition {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.contains("/api/session/archive") }
        }
        XCTAssertTrue(answered)
        _ = try await requireElement(in: window, label: "Fork fixture reply")
        XCTAssertEqual(chats.count, 1)
        XCTAssertTrue(retainedParent().viewModel === retained.viewModel, "The archive response replaced the parent's view model")
        if refused {
            _ = try await requireElement(in: window) {
                $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
                    && $0.accessibilityCustomActions?.contains { $0.name == "Archive" } == true
            }
        } else {
            let gone = await awaitNoElement(in: window) {
                $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
                    && $0.accessibilityCustomActions?.contains { $0.name == "Archive" } == true
            }
            XCTAssertTrue(gone)
            HostedAccessibility.activate(try await requireElement(in: window, label: "Memory"))
            let released = await awaitCondition { chats.count == 0 }
            XCTAssertTrue(released, "Replacing the parent root must release its archived retained chat")
        }
        window.isHidden = true
        window.rootViewController = nil
    }

    func testPoppingAForkMakesParentRemovalReplaceTheRoot() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.forkSessionArgument,
                                      UITestFixtureEnvironment.holdSessionRemovalArgument], for: self)
        let window = try await openChat(fixture, size: HostedSize.phone)
        try await sendFromComposer("/branch", in: window)
        _ = try await requireElement(in: window, label: "Fork fixture reply")
        let navigation = try XCTUnwrap(HostedAccessibility.titleMenuController(in: window)?.navigationController)
        XCTAssertEqual(navigation.viewControllers.count, 2)
        navigation.popViewController(animated: false)
        let popped = await awaitNoElement(in: window) { $0.accessibilityLabel == "Fork fixture reply" }
        XCTAssertTrue(popped)
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        let ready = await awaitCondition { self.titleMenu(in: window) != nil }
        XCTAssertTrue(ready)
        let menu = try XCTUnwrap(titleMenu(in: window))
        HostedAccessibility.activate(try XCTUnwrap(actions(in: menu).first { $0.title == "Archive" }))
        let removed = await awaitNoElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        XCTAssertTrue(removed, "Popping a fork must stop reporting it as displayed before removing the parent")
        _ = try await requireElement(in: window, label: "Send")
        XCTAssertNil(titleMenu(in: window))
        fixture.releaseHeldLoads()
    }

    func testSidebarRemovalOfAnUndisplayedRememberedChatClearsRestoreAndRetainedChat() async throws {
        let fixture = try FixtureApp(for: self)
        let chats = ChatViewModelCache()
        let window = try hostWindow(fixture.sessionList(chats: chats))
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
        })
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        XCTAssertEqual(chats.count, 1)
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window, label: "Memory"))
        _ = try await requireElement(in: window, label: "User Profile")
        try await openSidebar(in: window)
        let parent = try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
        }
        let archive = try XCTUnwrap(parent.accessibilityCustomActions?.first { $0.name == "Archive" })
        XCTAssertTrue(archive.actionHandler?(archive) ?? false)
        let cleared = await awaitCondition {
            SessionNavigationPersistence.load(for: UITestFixtureEnvironment.serverURL) == nil && chats.count == 0
        }
        XCTAssertTrue(cleared, "The removed chat stayed retained or eligible for launch restore")
        HostedAccessibility.activate(try await requireElement(in: window, label: "Close navigation"))
        _ = try await requireElement(in: window, label: "User Profile")
    }

    func testRefusedArchiveRestoresTheOpenChat() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.holdSessionRemovalArgument, UITestFixtureEnvironment.refuseSessionRemovalArgument], for: self)
        let window = try await openChat(fixture, size: HostedSize.phone)
        let archive = try XCTUnwrap(actions(in: try XCTUnwrap(titleMenu(in: window))).first { $0.title == "Archive" })
        HostedAccessibility.activate(archive)
        let removed = await awaitNoElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        XCTAssertTrue(removed)
        await releaseHeldRequest(of: fixture)
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        let restored = await awaitCondition { self.titleMenu(in: window) != nil }
        XCTAssertTrue(restored)
    }
}

/// The sidebar opens a second independently editable chat in the existing arrangement.
extension RegularSplitHostedTests {
    func testRefusedArchiveRestoresOnlyTheSecondaryChat() async throws {
        try requireArrangement()
        let fixture = try FixtureApp([UITestFixtureEnvironment.holdSessionRemovalArgument,
                                      UITestFixtureEnvironment.refuseSessionRemovalArgument], for: self)
        let window = try await openChat(fixture, size: HostedSize.padLandscape)
        try await typeIntoComposer("Keep the primary draft", in: window)
        try await openSecondChat(in: window)
        _ = try await requireSplitAction("Make Primary", in: window)
        HostedAccessibility.activate(try await requireElement(in: window, label: "Sidebar"))
        let row = try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix("Fixture Session 01") == true
                && $0.accessibilityCustomActions?.contains { $0.name == "Archive" } == true
        }
        let archive = try XCTUnwrap(row.accessibilityCustomActions?.first { $0.name == "Archive" })
        XCTAssertTrue(archive.actionHandler?(archive) ?? false)
        if let close = HostedAccessibility.element(in: window, label: "Close navigation") {
            HostedAccessibility.activate(close)
        }
        let removed = await awaitCondition { HostedAccessibility.toolbarItem("Make Primary", in: window) == nil }
        XCTAssertTrue(removed, "Archiving the secondary chat must close it before the server answers")
        XCTAssertEqual(composerDraftText(in: window), "Keep the primary draft")
        await releaseHeldRequest(of: fixture)
        _ = try await requireSplitAction("Make Primary", in: window)
        _ = try await requireElement(in: window, label: "Fixture Session 01 reply")
        XCTAssertEqual(composerDraftText(in: window), "Keep the primary draft")
    }

    func testEachSplitChatOwnsItsActionsAndTheDividerResizesBothPanes() async throws {
        try requireArrangement()
        let split = try await openChat(size: HostedSize.padLandscape)
        try await typeIntoComposer("Primary draft", in: split.window)
        try await openSecondChat(in: split.window)
        // The trailing chat keeps the system bar; the leading chat's copy of it is drawn by the App.
        let makePrimary = await nativeSplitAction("Make Primary", in: split.window)
        XCTAssertNotNil(makePrimary, "Make Primary must be a native bar item of the trailing chat")
        XCTAssertNotNil(HostedAccessibility.toolbarItem("Close", in: split.window), "Close must be a native bar item of the trailing chat")
        let nativeFiles = HostedAccessibility.toolbarItems(in: split.window).filter {
            $0.title == "Files" || $0.accessibilityLabel == "Files" || $0.primaryAction?.title == "Files"
        }
        XCTAssertEqual(nativeFiles.count, 1, "Only the trailing chat's Files joins the native bar")
        let leadingFiles = await awaitElement(in: split.window) {
            $0.accessibilityLabel == "Files" && $0.accessibilityFrame.midX < split.window.bounds.midX
        }
        XCTAssertNotNil(leadingFiles, "The leading chat's copy of the bar needs its own Files action")
        let bar = makePrimary.flatMap { HostedAccessibility.navigationController(showing: $0, in: split.window) }
        XCTAssertEqual(bar?.isNavigationBarHidden, false, "Two chats must keep the system navigation bar")
        try await typeIntoComposer("Secondary draft", in: split.window,
            region: split.window.bounds.divided(atDistance: split.window.bounds.width / 2, from: .maxXEdge).slice)
        split.window.endEditing(true)
        let divider = await awaitElement(in: split.window) {
            HostedAccessibility.identifier(of: $0) == "chat-split-divider"
        }
        XCTAssertNotNil(divider, "Two flat chat panes need a resizable divider")
        if let divider {
            let before = splitComposers(in: split.window).map { $0.convert($0.bounds, to: split.window).width }
            XCTAssertEqual(before.count, 2)
            divider.accessibilityIncrement()
            let resized = await awaitCondition {
                let widths = self.splitComposers(in: split.window).map { $0.convert($0.bounds, to: split.window).width }
                guard before.count == 2, widths.count == 2 else { return false }
                return widths[0] > before[0] + 20 && widths[1] < before[1] - 20
            }
            XCTAssertTrue(resized, "Adjusting the divider must change the two pane widths")
        }
        XCTAssertEqual(splitComposers(in: split.window).map { $0.text ?? "" }, ["Primary draft", "Secondary draft"])
        let left = try XCTUnwrap(leadingFiles)
        XCTAssertLessThan(left.accessibilityFrame.midX, split.window.bounds.width / 4,
                          "The primary chat's actions belong at its outer left edge")
        XCTAssertTrue(nativeFiles.allSatisfy { isTrailingBarItem($0, in: split.window) },
                      "The secondary chat's actions belong at the bar's trailing edge")
        settle(window: split.window)
        func currentFrames() -> [CGRect] {
            self.splitComposers(in: split.window).map { $0.convert($0.bounds, to: split.window) }
                + HostedAccessibility.elements(in: split.window).filter { $0.accessibilityLabel == "Files" }.map(\.accessibilityFrame)
        }
        let settledFrames = await awaitQuiet(currentFrames)
        XCTAssertNotNil(settledFrames, "The resized editors and their action bars must settle before capture")
        attachHostedScreenshot(split.window, name: "two-chats-resized-first-frame")
        let renderedFrames = await awaitQuiet(currentFrames)
        XCTAssertNotNil(renderedFrames, "The full-size rendering must settle without further input")
        attachHostedScreenshot(split.window, name: "two-chats-resized-with-pane-actions")
        let sessions = try await split.fixture.client.sessions()
        let secondaryID = try XCTUnwrap(sessions.sessions?.first { $0.title == "Fixture Session 01" }?.sessionId)
        let primaryID = try XCTUnwrap(sessions.sessions?.first { $0.title == UITestFixtureURLProtocol.sessionTitle }?.sessionId)
        let navigation = try XCTUnwrap(bar)
        UITestFixtureURLProtocol.targetedDirectoryReads.withLock { $0 = [] }
        HostedAccessibility.activate(left)
        let openedPrimaryFiles = await awaitCondition {
            UITestFixtureURLProtocol.targetedDirectoryReads.withLock { !$0.isEmpty } && navigation.viewControllers.count > 1
        }
        XCTAssertTrue(openedPrimaryFiles, "The leading chat's Files action must open its browser")
        XCTAssertEqual(UITestFixtureURLProtocol.targetedDirectoryReads.withLock { Set($0) }, [primaryID],
                       "The left pane's Files action must address the left chat")
        navigation.popViewController(animated: false)
        _ = try await requireSplitAction("Make Primary", in: split.window)
        UITestFixtureURLProtocol.targetedDirectoryReads.withLock { $0 = [] }
        let secondaryFiles = try XCTUnwrap(HostedAccessibility.toolbarItems(in: split.window).first {
            $0.title == "Files" || $0.accessibilityLabel == "Files" || $0.primaryAction?.title == "Files"
        }, "The trailing chat's Files must stay in the native bar")
        HostedAccessibility.activate(secondaryFiles)
        let openedFiles = await awaitCondition {
            UITestFixtureURLProtocol.targetedDirectoryReads.withLock { !$0.isEmpty }
        }
        XCTAssertTrue(openedFiles, "The secondary Files action must open its browser")
        XCTAssertEqual(UITestFixtureURLProtocol.targetedDirectoryReads.withLock { Set($0) }, [secondaryID],
                       "The right pane's Files action must address the right chat, never the left chat")
        let navigableBrowser = await awaitCondition {
            navigation.viewControllers.count > 1 && !navigation.isNavigationBarHidden
        }
        XCTAssertTrue(navigableBrowser, "The pushed Files browser must expose its navigation bar")
    }

    func testSidebarOverTwoChatsStillShowsItsRows() async throws {
        try requireArrangement()
        let split = try await openChat(size: HostedSize.padLandscape)
        try await openSecondChat(in: split.window)
        _ = try await requireSplitAction("Make Primary", in: split.window)
        if let sidebar = HostedAccessibility.toolbarItem("Sidebar", in: split.window) {
            XCTAssertTrue(HostedAccessibility.activate(sidebar))
        } else {
            HostedAccessibility.activate(try await requireElement(in: split.window, label: "Sidebar"))
        }
        _ = try await requireElement(in: split.window,
            "Opening the sidebar over two chats must show the chat list, not an empty drawer") {
            $0.accessibilityLabel?.hasPrefix("Fixture Session 02") == true
        }
        attachHostedScreenshot(split.window, name: "two-chats-sidebar-rows")
    }

    func testOpenBesideShowsTwoIndependentComposersOnIPad() async throws {
        try requireArrangement()
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList(), size: HostedSize.padLandscape) {
            $0.horizontalSizeClass = .regular
            $0.verticalSizeClass = .regular
        }
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
        })
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        try await typeIntoComposer("Primary draft", in: window)
        window.endEditing(true)
        _ = await awaitQuiet { self.splitComposers(in: window).map { $0.text ?? "" } }
        attachHostedScreenshot(window, name: "ipad-single-chat")
        try await openSidebar(in: window)
        let row = try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix("Fixture Session 01") == true
        }
        let beside = try XCTUnwrap(row.accessibilityCustomActions?.first { $0.name == "Open Beside" },
                                  "The sidebar session row offers no Open Beside action with a chat open on iPad landscape; actions: \(row.accessibilityCustomActions?.map(\.name) ?? [])")
        XCTAssertTrue(beside.actionHandler?(beside) ?? false)
        _ = try await requireSplitAction("Make Primary", in: window)
        try await typeIntoComposer("Secondary draft", in: window,
            region: window.bounds.divided(atDistance: window.bounds.width / 2, from: .maxXEdge).slice)
        window.endEditing(true)
        settle()
        let drafts = await awaitQuiet { self.splitComposers(in: window).map { $0.text ?? "" } }
        XCTAssertEqual(drafts, ["Primary draft", "Secondary draft"])
        attachHostedScreenshot(window, name: "ipad-two-chats")
        HostedAccessibility.activate(try await requireSplitAction("Make Primary", in: window))
        let swapped = await awaitCondition {
            self.splitComposers(in: window).map(\.text) == ["Secondary draft", "Primary draft"]
        }
        XCTAssertTrue(swapped, "Make Primary must swap chats without exchanging their drafts")
        let swappedFrames = await awaitQuiet {
            self.splitComposers(in: window).map { $0.convert($0.bounds, to: window) }
        }
        XCTAssertNotNil(swappedFrames, "The swapped composer layout must settle")
        let close = try await requireSplitAction("Close", in: window)
        XCTAssertTrue(isTrailingBarItem(close, in: window), "Close belongs to the bar's trailing edge")
        attachHostedScreenshot(window, name: "ipad-two-chats-swapped")
        let sends = elements(in: window).filter { $0.accessibilityLabel == "Send" }
            .sorted { $0.accessibilityFrame.minX < $1.accessibilityFrame.minX }
        HostedAccessibility.activate(try XCTUnwrap(sends.first))
        let sent = await awaitCondition {
            !self.splitComposers(in: window).contains { $0.text == "Secondary draft" }
                && self.splitComposers(in: window).contains { $0.text == "Primary draft" }
        }
        XCTAssertTrue(sent, "Sending in the new primary must leave the other draft intact")
        let sentRow = try await requireElement(in: window) {
            $0.accessibilityLabel?.contains("Secondary draft") == true && $0.accessibilityLabel != "Message"
        }
        XCTAssertLessThan(sentRow.accessibilityFrame.midX, window.bounds.midX, "Only the sending chat renders its optimistic message")
        _ = await awaitQuiet { self.splitComposers(in: window).map { $0.text ?? "" } }
        attachHostedScreenshot(window, name: "ipad-two-chats-after-send")
        HostedAccessibility.activate(try await requireSplitAction("Close", in: window))
        let closed = await awaitCondition { HostedAccessibility.toolbarItem("Make Primary", in: window) == nil }
        XCTAssertTrue(closed)
        XCTAssertFalse(splitComposers(in: window).contains { $0.text == "Primary draft" })
    }

    func testFilesPushWhileTwoDuoChatsShareTheArrangement() async throws {
        try requireArrangement()
        let window = try await openCompanionChat(["--ui-test-chat-companion"],
            size: HostedSize.duoInnerLandscape)
        _ = try await requireCompanionPageWithClosedSidebar(in: window)
        try await openSecondChat(in: window)
        _ = try await requireSplitAction("Make Primary", in: window)
        // Two chats title themselves inline; the trailing chat's native items locate the shared navigation stack.
        let makePrimary = try XCTUnwrap(HostedAccessibility.toolbarItem("Make Primary", in: window))
        let navigation = try XCTUnwrap(HostedAccessibility.navigationController(showing: makePrimary, in: window))
        press(try await filesButton(in: window))
        _ = try await requireElement(in: window, label: "Search files")
        XCTAssertNil(filesInspector(in: window), "Files must push while two chats are beside each other")
        XCTAssertGreaterThan(navigation.viewControllers.count, 1)
    }

    func testDuoSecondChatYieldsTheCompanionPageAndSurvivesAFold() async throws {
        try requireArrangement()
        let display = HostedDuoDisplay()
        let window = try await openCompanionChat(["--ui-test-chat-companion"],
            size: HostedSize.duoInnerLandscape, display: display)
        let companionBefore = await companionTitle("Alpha.swift", in: window)
        XCTAssertNotNil(companionBefore)
        try await typeIntoComposer("Keep the primary draft", in: window)
        window.endEditing(true)
        try await openSecondChat(in: window)
        _ = try await requireSplitAction("Make Primary", in: window)
        _ = try await requireElement(in: window, "The secondary pane must load its own session") {
            $0.accessibilityLabel == "Fixture Session 01 reply" && $0.accessibilityFrame.midX > window.bounds.midX
        }
        XCTAssertNil(companionPage(in: window), "The second chat must occupy the companion page's slot")
        attachHostedScreenshot(window, name: "duo-two-chats")
        foldDuo(window, display: display, inner: HostedSize.duoInnerLandscape, closed: true)
        let collapsed = await awaitCondition { HostedAccessibility.toolbarItem("Make Primary", in: window) == nil }
        XCTAssertTrue(collapsed)
        XCTAssertEqual(composerDraftText(in: window), "Keep the primary draft")
        attachHostedScreenshot(window, name: "duo-two-chats-closed")
        foldDuo(window, display: display, inner: HostedSize.duoInnerLandscape, closed: false)
        _ = try await requireSplitAction("Make Primary", in: window)
        _ = try await requireElement(in: window, "Unfolding must restore the secondary session, not the primary transcript") {
            $0.accessibilityLabel == "Fixture Session 01 reply" && $0.accessibilityFrame.midX > window.bounds.midX
        }
        XCTAssertTrue(splitComposers(in: window).contains { $0.text == "Keep the primary draft" })
        attachHostedScreenshot(window, name: "duo-two-chats-restored")
        HostedAccessibility.activate(try await requireSplitAction("Close", in: window))
        let companionAfter = await companionTitle("Alpha.swift", in: window)
        XCTAssertNotNil(companionAfter, "Close must restore the companion page")
        attachHostedScreenshot(window, name: "duo-companion-restored")
    }

    func testDuoOuterLandscapeShowsOnlyThePrimaryChatAndDraft() async throws {
        try requireArrangement()
        let display = HostedDuoDisplay()
        let window = try await openCompanionChat([], size: HostedSize.duoInnerLandscape, writes: false, display: display)
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        try await typeIntoComposer("Keep the primary draft", in: window)
        window.endEditing(true)
        try await openSecondChat(in: window)
        _ = try await requireSplitAction("Make Primary", in: window)
        _ = try await requireElement(in: window, label: "Fixture Session 01 reply")
        foldDuo(window, display: display, inner: HostedSize.duoInnerLandscape, closed: true)
        let scene = try XCTUnwrap(window.windowScene)
        addTeardownBlock { @MainActor in
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: .portrait))
            let restored = await self.awaitCondition { scene.interfaceOrientation == .portrait }
            XCTAssertTrue(restored, "Restore the scene before the next hosted test")
        }
        scene.requestGeometryUpdate(.iOS(interfaceOrientations: .landscapeRight))
        let rotated = await awaitCondition { scene.interfaceOrientation == .landscapeRight }
        XCTAssertTrue(rotated, "The folded Duo must rotate to its outer landscape display")
        window.traitOverrides.horizontalSizeClass = .regular
        window.traitOverrides.verticalSizeClass = .compact
        display.sizeClass = .regular
        let traitsApplied = await awaitCondition {
            window.traitCollection.horizontalSizeClass == .regular && window.traitCollection.verticalSizeClass == .compact
        }
        XCTAssertTrue(traitsApplied)
        commitDisplay(of: window)
        window.frame = CGRect(origin: .zero, size: HostedSize.duoOuterLandscape)
        window.layoutIfNeeded()
        let landscapeSize = await awaitQuiet { window.bounds.size }
        XCTAssertEqual(landscapeSize, HostedSize.duoOuterLandscape, "The folded window must reach outer-display landscape")
        let collapsedLandscape = await awaitCondition { HostedAccessibility.toolbarItem("Make Primary", in: window) == nil }
        XCTAssertTrue(collapsedLandscape, "Compact-height outer landscape must show only the primary chat")
        XCTAssertFalse(elements(in: window).contains { $0.accessibilityLabel == "Fixture Session 01 reply" })
        XCTAssertEqual(composerDraftText(in: window), "Keep the primary draft")
        attachHostedScreenshot(window, name: "duo-two-chats-outer-landscape")
    }

    func testTwoChatsOccupySeparateBookFoldRegions() async throws {
        try requireArrangement()
        let fixture = try FixtureApp(for: self)
        let fold = CGRect(x: 470, y: -100, width: 10, height: 2000)
        let window = try hostWindow(fixture.sessionList().environment(\.chatDivisionFramesForTesting, [fold]),
                                    size: HostedSize.duoInnerLandscape) {
            $0.horizontalSizeClass = .regular
            $0.verticalSizeClass = .regular
        }
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
        })
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        try await typeIntoComposer("Leading book draft", in: window)
        try await openSecondChat(in: window)
        _ = try await requireSplitAction("Make Primary", in: window)
        try await typeIntoComposer("Trailing book draft", in: window,
            region: window.bounds.divided(atDistance: window.bounds.width / 2, from: .maxXEdge).slice)
        window.endEditing(true)
        settle()
        let settled = await awaitQuiet {
            self.splitComposers(in: window).map { $0.convert($0.bounds, to: window) }
        }
        let composers = try XCTUnwrap(settled, "The book-pose composer layout must settle")
        XCTAssertEqual(composers.count, 2)
        XCTAssertLessThanOrEqual(try XCTUnwrap(composers.first).maxX, fold.minX + 1)
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(composers.last).minX, fold.maxX - 1)
        attachHostedScreenshot(window, name: "duo-book-two-chats")
    }

    func testOpenBesideIsAbsentOnPhoneInPortrait() async throws {
        try await assertOpenBesideIsAbsent(size: HostedSize.phone, horizontal: .compact, vertical: .regular, name: "phone")
    }

    func testOpenBesideIsAbsentOnPhoneInLandscape() async throws {
        try await assertOpenBesideIsAbsent(size: HostedSize.phoneLandscape, horizontal: .regular, vertical: .compact,
                                           name: "phone-landscape")
    }

    func testOpenBesideIsAbsentOnDuoInPortrait() async throws {
        try await assertOpenBesideIsAbsent(size: HostedSize.duoInner, horizontal: .regular, vertical: .regular, name: "duo-portrait")
    }

    private func assertOpenBesideIsAbsent(
        size: CGSize, horizontal: UIUserInterfaceSizeClass, vertical: UIUserInterfaceSizeClass, name: String
    ) async throws {
        // Keep the session rows visible in the short landscape drawer. Their placement is covered separately.
        let keys = [SectionVisibilitySettings.tasksKey, SectionVisibilitySettings.kanbanKey,
                    SectionVisibilitySettings.skillsKey, SectionVisibilitySettings.memoryKey, SectionVisibilitySettings.insightsKey]
        let previous = keys.map { UserDefaults.standard.object(forKey: $0) }
        defer {
            for (key, value) in zip(keys, previous) { UserDefaults.standard.set(value, forKey: key) }
        }
        for key in keys { UserDefaults.standard.set(false, forKey: key) }
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList(), size: size) {
            $0.horizontalSizeClass = horizontal
            $0.verticalSizeClass = vertical
        }
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
        })
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        try await openSidebar(in: window)
        let row = try await requireElement(in: window) { $0.accessibilityLabel?.hasPrefix("Fixture Session 01") == true }
        XCTAssertFalse(row.accessibilityCustomActions?.contains { $0.name == "Open Beside" } == true)
        attachHostedScreenshot(window, name: "\(name)-no-open-beside")
        window.isHidden = true
        window.rootViewController = nil
    }

    /// TAL-2389: a sidebar with every section row shown, opened in an iPad landscape window with `opener`.
    private func newWindowSidebar(opener: WindowOpener?) async throws -> UIWindow {
        let keys = [SectionVisibilitySettings.tasksKey, SectionVisibilitySettings.kanbanKey,
                    SectionVisibilitySettings.skillsKey, SectionVisibilitySettings.memoryKey, SectionVisibilitySettings.insightsKey]
        let previous = keys.map { UserDefaults.standard.object(forKey: $0) }
        addTeardownBlock { @MainActor in
            for (key, value) in zip(keys, previous) { UserDefaults.standard.set(value, forKey: key) }
        }
        for key in keys { UserDefaults.standard.set(true, forKey: key) }
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList().environment(\.windowOpener, opener), size: HostedSize.padLandscape) {
            $0.horizontalSizeClass = .regular
            $0.verticalSizeClass = .regular
        }
        try await openSidebar(in: window)
        return window
    }

    private func newWindowAction(on label: String, in window: UIWindow) async throws -> UIAccessibilityCustomAction? {
        let row = try await requireElement(in: window) { $0.accessibilityLabel?.hasPrefix(label) == true }
        return row.accessibilityCustomActions?.first { $0.name == "Open in New Window" }
    }

    private static let newWindowSections = ["Tasks", "Kanban", "Skills", "Memory", "Insights", "Decisions"]

    /// TAL-2389: "Open in New Window" on a sidebar chat or section row opens that chat or section in a new window.
    func testOpenInNewWindowOpensTheChatOrSection() async throws {
        var opened: [OpenWindowTarget] = []
        let window = try await newWindowSidebar(opener: WindowOpener { target, _, _ in opened.append(target) })
        let chatAction = try await newWindowAction(on: "Fixture Session 01", in: window)
        let chat = try XCTUnwrap(chatAction, "The sidebar session row offers no Open in New Window action")
        XCTAssertTrue(chat.actionHandler?(chat) ?? false)
        for label in Self.newWindowSections {
            let found = try await newWindowAction(on: label, in: window)
            let action = try XCTUnwrap(found, "\(label) offers no Open in New Window")
            XCTAssertTrue(action.actionHandler?(action) ?? false)
        }
        XCTAssertEqual(opened, [.session("ui-fixture-session-1"), .section(.tasks), .section(.kanban), .section(.skills),
                                .section(.memory), .section(.insights), .section(.decisions)])
        attachHostedScreenshot(window, name: "open-in-new-window-sidebar")
    }

    /// TAL-2389: a device that shows one window offers no Open in New Window on any sidebar row.
    func testOpenInNewWindowIsAbsentWhereOneWindowShows() async throws {
        let window = try await newWindowSidebar(opener: nil)
        for label in ["Fixture Session 01"] + Self.newWindowSections {
            let action = try await newWindowAction(on: label, in: window)
            XCTAssertNil(action, "A device that shows one window offers no new window on \(label)")
        }
    }

    /// TAL-2389: Open in New Window on a chat another window shows brings that window forward and opens none.
    func testOpenInNewWindowBringsForwardTheWindowShowingTheChat() async throws {
        let previousBringForward = AppIntentRouter.shared.bringForward
        var broughtForward: [String] = []
        AppIntentRouter.shared.bringForward = { broughtForward.append($0) }
        let shown = SessionNotificationRefresh.ShownChat(
            try XCTUnwrap(SessionNotificationRefresh.VisibleChat(server: UITestFixtureEnvironment.serverURL,
                                                                 sessionID: "ui-fixture-session-1")),
            window: "other-window", isActive: false
        )
        SessionNotificationRefresh.updateVisibleChat(from: nil, to: shown)
        defer {
            SessionNotificationRefresh.updateVisibleChat(from: shown, to: nil)
            AppIntentRouter.shared.bringForward = previousBringForward
        }
        var opened: [OpenWindowTarget] = []
        let window = try await newWindowSidebar(opener: WindowOpener { target, _, _ in opened.append(target) })
        let chatAction = try await newWindowAction(on: "Fixture Session 01", in: window)
        let chat = try XCTUnwrap(chatAction)
        XCTAssertTrue(chat.actionHandler?(chat) ?? false)
        XCTAssertEqual(broughtForward, ["other-window"])
        XCTAssertEqual(opened, [])
    }

    /// TAL-2389: a sidebar chat's drag carries the open-window activity only where it can open a window, so a drop on
    /// the screen edge opens the chat in a new window.
    func testSidebarChatDragCarriesTheOpenWindowActivity() {
        let session = SessionSummary(sessionId: "ui-fixture-session-1")
        XCTAssertTrue(SidebarChatDrag.provider(for: session, opensWindow: true).canLoadObject(ofClass: NSUserActivity.self))
        XCTAssertFalse(SidebarChatDrag.provider(for: session).canLoadObject(ofClass: NSUserActivity.self))
    }

    func testMakePrimaryKeepsALocallyPushedForkLoaded() async throws {
        try requireArrangement()
        let fixture = try FixtureApp([UITestFixtureEnvironment.forkSessionArgument], for: self)
        let window = try hostWindow(fixture.sessionList(), size: HostedSize.padLandscape) {
            $0.horizontalSizeClass = .regular
            $0.verticalSizeClass = .regular
        }
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix(UITestFixtureURLProtocol.sessionTitle) == true
        })
        _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        try await sendFromComposer("/branch", in: window)
        _ = try await requireElement(in: window, label: "Fork fixture reply")
        window.endEditing(true)
        try await openSidebar(in: window)
        let row = try await requireElement(in: window) {
            $0.accessibilityLabel?.hasPrefix("Fixture Session 02") == true
                && $0.accessibilityCustomActions?.contains { $0.name == "Open Beside" } == true
        }
        let beside = try XCTUnwrap(row.accessibilityCustomActions?.first { $0.name == "Open Beside" })
        XCTAssertTrue(beside.actionHandler?(beside) ?? false)
        _ = try await requireElement(in: window, label: "Fixture Session 02 reply")
        _ = try await requireSplitAction("Make Primary", in: window)
        func transcriptLoads() -> Int {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == "/api/session" }.count }
        }
        let quietBefore = await awaitQuiet(transcriptLoads)
        let before = try XCTUnwrap(quietBefore)
        HostedAccessibility.activate(try await requireSplitAction("Make Primary", in: window))
        _ = try await requireElement(in: window) {
            $0.accessibilityLabel == "Fork fixture reply" && $0.accessibilityFrame.midX > window.bounds.midX
        }
        let quietAfter = await awaitQuiet(transcriptLoads)
        XCTAssertEqual(quietAfter, before, "Moving a locally pushed fork between panes must keep its loaded model and stream")
    }

    /// The trailing chat's native bar item `title`, once its bar shows it.
    private func nativeSplitAction(_ title: String, in window: UIWindow) async -> UIBarButtonItem? {
        var item: UIBarButtonItem?
        _ = await awaitCondition {
            item = HostedAccessibility.toolbarItem(title, in: window)
            return item != nil
        }
        return item
    }

    private func requireSplitAction(_ title: String, in window: UIWindow,
                                    file: StaticString = #filePath, line: UInt = #line) async throws -> UIBarButtonItem {
        let item = await nativeSplitAction(title, in: window)
        return try XCTUnwrap(item, "Missing native \(title)", file: file, line: line)
    }

    /// Whether `item` is one of the trailing items of a page in `window`.
    private func isTrailingBarItem(_ item: UIBarButtonItem, in window: UIWindow) -> Bool {
        var controllers = window.rootViewController.map { [$0] } ?? []
        while let controller = controllers.popLast() {
            let navigationItem = controller.navigationItem
            let trailing = (navigationItem.rightBarButtonItems ?? []) + navigationItem.trailingItemGroups.flatMap(\.barButtonItems)
            if trailing.contains(where: { $0 === item }) { return true }
            controllers += controller.children
        }
        return false
    }

    private func requireCompanionPageWithClosedSidebar(in window: UIWindow) async throws -> UISplitViewController {
        let title = await companionTitle("Alpha.swift", in: window)
        _ = try XCTUnwrap(title, "The companion page never showed")
        let split = try XCTUnwrap(HostedAccessibility.splitViewController(under: window.rootViewController))
        // The transcript can show the write while UIKit still reports the old sidebar column.
        let closed = await awaitCondition { split.displayMode == .secondaryOnly }
        return try XCTUnwrap(closed ? split : nil, "The companion page did not take the sidebar column's room")
    }

    private func openSecondChat(in window: UIWindow) async throws {
        window.endEditing(true)
        try await openSidebar(in: window)
        let row = try await requireElement(in: window) { $0.accessibilityLabel?.hasPrefix("Fixture Session 01") == true }
        let action = try XCTUnwrap(row.accessibilityCustomActions?.first { $0.name == "Open Beside" })
        XCTAssertTrue(action.actionHandler?(action) ?? false)
    }

    private func splitComposers(in window: UIWindow) -> [UITextView] {
        func find(_ view: UIView) -> [UITextView] {
            if let editor = view as? UITextView, editor.isEditable, !editor.isHidden { return [editor] }
            return view.subviews.flatMap(find)
        }
        return find(window).sorted {
            $0.convert($0.bounds, to: window).minX < $1.convert($1.bounds, to: window).minX
        }
    }
}

/// A drag from a sidebar row moving over a hosted window, delivered to whichever drop destination UIKit would pick at
/// each point: leaving one destination exits it before the next is entered.
@MainActor
final class HostedSidebarDrag {
    private let window: UIWindow
    private unowned let test: XCTestCase
    var point: CGPoint
    var endSource: (UIDropOperation) -> Void = { _ in }
    private var target: (UIDropInteraction, UIDropInteractionDelegate)?
    lazy var session = HostedDropSession(providers: [], window: window, isLocal: true) { [unowned self] in self.point }

    init(window: UIWindow, test: XCTestCase, point: CGPoint) {
        self.window = window
        self.test = test
        self.point = point
    }

    func hover(at point: CGPoint) -> UIDropOperation {
        self.point = point
        let next = test.dropTarget(for: session, at: point, in: window)
        if next?.0 !== target?.0 {
            if let (interaction, delegate) = target { delegate.dropInteraction?(interaction, sessionDidExit: session) }
            target = next
            if let (interaction, delegate) = next { delegate.dropInteraction?(interaction, sessionDidEnter: session) }
        }
        guard let (interaction, delegate) = target else { return .cancel }
        return delegate.dropInteraction?(interaction, sessionDidUpdate: session).operation ?? .cancel
    }

    /// The destination now under the drag, for a failure message.
    var targetDescription: String {
        guard let (interaction, delegate) = target else { return "no destination" }
        var chain: [String] = []
        var view = interaction.view
        while let current = view, chain.count < 12 {
            chain.append(String(describing: type(of: current)))
            view = current.superview
        }
        return "\(type(of: delegate)) on \(chain.joined(separator: " < "))"
    }

    func drop() {
        if let (interaction, delegate) = target {
            delegate.dropInteraction?(interaction, performDrop: session)
            delegate.dropInteraction?(interaction, sessionDidEnd: session)
        }
        target = nil
        endSource(.copy)
    }

    func cancel() {
        if let (interaction, delegate) = target {
            delegate.dropInteraction?(interaction, sessionDidExit: session)
            delegate.dropInteraction?(interaction, sessionDidEnd: session)
        }
        target = nil
        endSource(.cancel)
    }
}

/// TAL-1398: a list update hands every row whose own state did not change an equal value, so `.equatable()` skips it,
/// in the sidebar's Recents and the Scheduled section list. The hosted lists only show the changed row re-render: on a
/// saturated runner SwiftUI re-runs every row without comparing them, so which rows it skips is not asserted.
extension SessionListHostedTests {
    func testAListUpdateChangesOnlyTheChangedRow() async throws {
        for list in ["Recents", "Scheduled"] {
            let scheduled = list == "Scheduled"
            let state = RowSkipState(sourceKind: scheduled ? "cron" : "webui")
            let client = deferredClient { request in
                if request.path == "/api/sessions" { request.complete(withJSON: state.sessionsJSON) }
                else { state.hold(request) }
            }
            let viewModel = SessionListViewModel(server: client.baseURL, client: client)
            _ = await viewModel.load()
            XCTAssertEqual(viewModel.sessions.count, 3, list)
            let actions = fixtureRowActions
            // The rows each list builds: Recents from the ordinary group in sidebar style, Scheduled from its cron rows.
            func rows() -> [String: SessionInteractiveRow] {
                let sessions = scheduled
                    ? viewModel.visibleSessions(searchText: "", selectedProjectID: nil).filter { $0.isCronSession && $0.archived != true }
                    : viewModel.sidebarSections(searchText: "", selectedProjectID: nil).ordinary
                let built = SessionInteractiveRow.rows(sessions, viewModel: viewModel, selectedSessionID: "row-b", actions: actions,
                                                       searchText: "", style: scheduled ? .regular : .sidebar)
                return Dictionary(uniqueKeysWithValues: built.map { ($0.session.id, $0) })
            }
            func changed(since before: [String: SessionInteractiveRow]) -> Set<String> {
                let after = rows()
                return Set(before.keys).union(after.keys).filter { before[$0] != after[$0] }
            }
            let recorder = ChatBodyEvaluationRecorder()
            ChatBodyEvaluationRecorder.installed = recorder
            defer { ChatBodyEvaluationRecorder.installed = nil }
            let window = try hostWindow(scheduled
                ? AnyView(NavigationStack {
                    GroupedSessionsView(title: list, isEnabled: true, emptySystemImage: "calendar", includes: { $0.isCronSession },
                                        viewModel: viewModel, selectedSessionID: "row-b", actions: actions)
                })
                : AnyView(RecentsRows(viewModel: viewModel, actions: actions)))
            _ = try await requireElement(in: window, "\(list): rows did not render") { $0.accessibilityLabel?.hasPrefix("Row c") == true }
            func reRenders(_ id: String) async -> Bool { await awaitCondition { recorder.counts["sessionRow:\(id)", default: 0] > 0 } }

            var before = rows()
            state.rename("row-b", to: "Row b renamed")
            recorder.reset()
            _ = await viewModel.load()
            XCTAssertEqual(changed(since: before), ["row-b"], "\(list): a title change")
            let renamed = await reRenders("row-b")
            XCTAssertTrue(renamed, "\(list): the renamed row did not re-render")

            before = rows()
            let rowA = try XCTUnwrap(viewModel.sessions.first { $0.sessionId == "row-a" })
            state.pin("row-a")
            recorder.reset()
            let pin = Task { await viewModel.setPinned(true, for: rowA) }
            let pinHeld = await awaitCondition { state.isHolding }
            XCTAssertTrue(pinHeld, "\(list): the pin never reached the server")
            XCTAssertEqual(changed(since: before), ["row-a"], "\(list): a pending pin")
            let pinShown = await reRenders("row-a")
            XCTAssertTrue(pinShown, "\(list): the pinned row did not re-render")
            state.release()
            _ = await pin.value
            XCTAssertEqual(changed(since: before), ["row-a"], "\(list): a pin")

            before = rows()
            let rowC = try XCTUnwrap(viewModel.sessions.first { $0.sessionId == "row-c" })
            state.archive("row-c")
            let archive = Task { await viewModel.archive(rowC) }
            let archiveHeld = await awaitCondition { state.isHolding }
            XCTAssertTrue(archiveHeld, "\(list): the archive never reached the server")
            XCTAssertEqual(changed(since: before), ["row-c"], "\(list): a pending archive")
            state.release()
            _ = await archive.value
            XCTAssertEqual(changed(since: before), ["row-c"], "\(list): an archive")

            let gone = await awaitNoElement(in: window) { $0.accessibilityLabel?.hasPrefix("Row c") == true }
            XCTAssertTrue(gone, "\(list): the archived row stayed")
            XCTAssertNotNil(HostedAccessibility.elements(in: window).first { $0.accessibilityLabel?.hasPrefix("Row b renamed") == true },
                            "\(list): the renamed row kept its old title")
            window.isHidden = true
            window.rootViewController = nil
        }
    }
}

/// The sidebar's Recents rows as `SessionListView` feeds them: the ordinary group, re-read on every list update.
private struct RecentsRows: View {
    let viewModel: SessionListViewModel
    let actions: SessionListRowActions
    var body: some View {
        List {
            SessionListRowsSection(viewModel: viewModel, sessions: viewModel.sidebarSections(searchText: "", selectedProjectID: nil).ordinary,
                                   emptyTitle: "", emptyDescription: nil, isSearchActive: false, searchText: "",
                                   selectedSessionID: "row-b", actions: actions)
        }
        .environment(\.sessionRowStyle, .sidebar)
    }
}

/// The server's rows. A pin or archive is held until `release()`, so the list shows it pending first.
private final class RowSkipState: @unchecked Sendable {
    private let lock = NSLock()
    private let sourceKind: String
    private var titles = ["row-a": "Row a", "row-b": "Row b", "row-c": "Row c"]
    private var pinned: Set<String> = []
    private var archived: Set<String> = []
    private var held: DeferredMockURLProtocol?
    init(sourceKind: String) { self.sourceKind = sourceKind }
    func rename(_ id: String, to title: String) { lock.withLock { titles[id] = title } }
    func pin(_ id: String) { lock.withLock { _ = pinned.insert(id) } }
    func archive(_ id: String) { lock.withLock { _ = archived.insert(id) } }
    var isHolding: Bool { lock.withLock { held != nil } }
    func hold(_ request: DeferredMockURLProtocol) { lock.withLock { held = request } }
    func release() {
        let request = lock.withLock { () -> DeferredMockURLProtocol? in defer { held = nil }; return held }
        request?.complete(withJSON: #"{"ok": true}"#)
    }
    var sessionsJSON: String {
        lock.withLock {
            let rows = titles.keys.sorted().filter { !archived.contains($0) }.map { id in
                #"{"session_id":"\#(id)","title":"\#(titles[id]!)","pinned":\#(pinned.contains(id)),"can_pin":true,"can_archive":true,"source_kind":"\#(sourceKind)"}"#
            }
            return #"{"sessions":[\#(rows.joined(separator: ","))]}"#
        }
    }
}

/// The phone's session list after its drawer opened once, dragged from closed through the drawer's own edge-pan handler.
@MainActor
private final class DrawerDrag {
    /// What the drawer draws: its toolbar's items besides the toggle, its bars' heights and its top list row's height.
    struct Layout: Equatable {
        var items: [String]
        var bars: [CGFloat]
        var topRow: CGFloat?
    }

    let window: UIWindow
    private let fixture: FixtureApp
    private let test: XCTestCase
    private let controller: AppSidebarController
    private let navigation: UINavigationController

    init(test: XCTestCase) async throws {
        self.test = test
        fixture = try FixtureApp(for: test)
        window = try test.hostWindow(fixture.sessionList())
        try await test.openSidebar(in: window)
        _ = try await test.requireElement(in: window) { $0.accessibilityLabel?.hasPrefix("Fixture Session 01") == true }
        controller = try XCTUnwrap(window.rootViewController?.firstDescendant(ofType: AppSidebarController.self))
        navigation = try XCTUnwrap(controller.children.first?.firstDescendant(ofType: UINavigationController.self))
        _ = await test.awaitRenderedQuiet(in: window) { self.layout() }
    }

    var sidebarIsHiddenFromVoiceOver: Bool { controller.children[0].view.accessibilityElementsHidden }
    var contentIsHiddenFromVoiceOver: Bool { controller.children[1].view.accessibilityElementsHidden }
    var focusedField: UITextField? { window.firstView(ofType: UITextField.self) { $0.isFirstResponder } }
    /// The drawer toggle names the committed intent, not the drawn position.
    var toggle: String? { labels.first { $0.hasSuffix(" navigation") } }
    private var labels: [String] {
        HostedAccessibility.toolbarItems(under: navigation).map { $0.accessibilityLabel ?? $0.title ?? "" }
    }

    func layout() -> Layout {
        let list = navigation.view.firstView(ofType: UICollectionView.self)
        let top = list?.visibleCells.map { $0.convert($0.bounds, to: nil).minY }.min()
        return Layout(
            items: labels.filter { $0 != toggle },
            bars: [
                navigation.isNavigationBarHidden ? 0 : navigation.navigationBar.bounds.height,
                navigation.isToolbarHidden ? 0 : navigation.toolbar.bounds.height,
            ].map { $0.rounded() },
            topRow: top?.rounded()
        )
    }

    /// Moves the drawer `fraction` of its width toward open, as the screen-edge pan would.
    func edgePan(_ state: UIGestureRecognizer.State, _ fraction: CGFloat) {
        controller.perform(NSSelectorFromString("edgePanned:"),
                           with: ScriptedPan(state: state, x: fraction * controller.revealWidth))
    }

    func close() async throws {
        let close = try await test.requireElement(in: window, label: "Close navigation")
        XCTAssertTrue(HostedAccessibility.activate(close))
        let closed = await test.awaitCondition { self.sidebarIsHiddenFromVoiceOver && self.layout().items.isEmpty }
        XCTAssertTrue(closed, "The drawer did not close")
    }
}

@MainActor
@Observable
private final class GrowingFile {
    var height: CGFloat = 16
    @ObservationIgnored var place = CGPoint.zero
}

/// Content that grows once more as its first growth lays out, as a file's lazy rows do.
private struct GrowingFileView: View {
    let file: GrowingFile
    @State private var laterRows: CGFloat = 0

    var body: some View {
        ScrollView {
            Color.clear.frame(height: file.height + laterRows)
                .onGeometryChange(for: Bool.self) { $0.size.height > 100 } action: { if $0 { laterRows = 1 } }
        }
        .keepsScrollOffset(Binding { file.place } set: { file.place = $0 })
    }
}
