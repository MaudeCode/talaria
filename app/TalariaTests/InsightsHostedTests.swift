import SwiftUI
import XCTest
@testable import Talaria
import TalariaKit

/// The Insights overhaul (TAL-1750): a Quotas tab of widget tiles opening an account's detail with every window,
/// pace and forecast, and a Usage tab with the stat grid and the charts drawn from the server series.
@MainActor
final class InsightsHostedTests: XCTestCase {
    /// Rendering clock: both fixture windows are live, their paces valid, and the fetch is twelve minutes old.
    static let now = ISO8601DateFormatter().date(from: "2030-01-01T00:12:00Z")!
    /// Clock times render in UTC and en_US (12-hour), so the same strings and pixels come out on every machine: CI runs
    /// in UTC on a simulator set to 24-hour time.
    static let utc = TimeZone(identifier: "UTC")!
    static let enUS = Locale(identifier: "en_US")

    static let pacedSource = """
    {"version": 1, "scope_id": "qscope_test", "profile_id": "default", "computed_at": "2030-01-01T00:00:00Z", "sources": [{
      "source_id": "qsrc_paced", "provider_id": "anthropic", "provider_label": "Claude", "account_label": "Claude Max", "plan": "Max",
      "is_active_provider": true, "supported": true, "status": "available", "fetched_at": "2030-01-01T00:00:00Z",
      "session_window_index": 0, "weekly_window_index": 1, "pace_window_index": 1,
      "urgency": {"remaining": "healthy", "pace": "warning"},
      "windows": [
        {"label": "Session", "window_seconds": 18000, "used_percent": 25, "remaining_percent": 75, "reset_at": "2030-01-01T03:00:00Z",
         "urgency": {"remaining": "healthy", "pace": "healthy"},
         "pace": {"expected_remaining_percent": 60, "pace_delta_percent": 15, "burn_rate": 0.62, "minutes_to_reset": 180,
                  "projected_minutes_to_empty": 540, "elapsed_minutes": 120, "valid_until": "2030-01-01T03:00:00Z", "status": "under"},
         "forecast": {"outcome": "safe", "budget_unit": "hour", "budget_percent": 25, "depletion_margin_minutes": 360}},
        {"label": "Weekly", "window_seconds": 604800, "used_percent": 70, "remaining_percent": 30, "reset_at": "2030-01-03T12:00:00Z",
         "urgency": {"remaining": "warning", "pace": "warning"},
         "pace": {"expected_remaining_percent": 36, "pace_delta_percent": -6, "burn_rate": 1.1, "minutes_to_reset": 3600,
                  "projected_minutes_to_empty": 3270, "elapsed_minutes": 6480, "valid_until": "2030-01-03T12:00:00Z", "status": "over"},
         "forecast": {"outcome": "warning", "budget_unit": "day", "budget_percent": 12, "depletion_margin_minutes": -330}},
        {"label": "Monthly", "window_seconds": 2592000, "used_percent": 10, "remaining_percent": 90, "reset_at": "2030-01-20T00:00:00Z",
         "urgency": {"remaining": "healthy", "pace": "healthy"}},
        {"label": "Opus", "used_percent": 5, "remaining_percent": 95, "reset_at": "2030-01-01T03:00:00Z",
         "urgency": {"remaining": "healthy", "pace": "healthy"}}
      ]}]}
    """

    static let plainSource = """
    {"version": 1, "scope_id": "qscope_test", "profile_id": "default", "sources": [{
      "source_id": "qsrc_plain", "provider_id": "openai-codex", "provider_label": "OpenAI Codex", "account_label": "Codex",
      "supported": true, "status": "available", "fetched_at": "2030-01-01T00:00:00Z", "is_stale": false,
      "stale_since": "2030-01-01T00:15:00Z",
      "windows": [{"label": "Session", "used_percent": 40, "remaining_percent": 60, "reset_at": "2030-01-01T02:00:00Z",
                   "pace_needs_refresh": false}]}]}
    """

    static func decode(_ json: String) throws -> ProviderQuotasResponse {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(ProviderQuotasResponse.self, from: Data(json.utf8))
    }

    /// The windows block alone, for `ImageRenderer` references (which draw a `List` as a placeholder).
    static func quotaWindowsView(_ json: String, referenceDate: Date = now) throws -> some View {
        let response = try decode(json)
        return ProviderQuotaWindowsView(
            source: response.sources[0],
            scopeID: response.scopeID ?? "",
            percentageMode: .remaining,
            referenceDate: referenceDate
        )
        .environment(\.timeZone, utc)
        .environment(\.locale, enUS)
    }

    static func detail(_ json: String, referenceDate: Date = now, isPinned: Bool = false, canPin: Bool = true) throws -> some View {
        let response = try decode(json)
        return NavigationStack {
            ProviderQuotaDetailView(
                source: response.sources[0],
                scopeID: response.scopeID ?? "",
                displayName: response.sources[0].providerLabel,
                percentageMode: .remaining,
                isRefreshing: false,
                isPinned: isPinned,
                canPin: canPin,
                referenceDate: referenceDate,
                refresh: {},
                togglePin: {},
                hide: {},
                openProviderSettings: {}
            )
        }
        .environment(\.timeZone, utc)
        .environment(\.locale, enUS)
    }

    private static func identified(_ identifier: String) -> (NSObject) -> Bool {
        { HostedAccessibility.identifier(of: $0) == identifier }
    }

    private static func labelled(prefix: String) -> (NSObject) -> Bool {
        { $0.accessibilityLabel?.hasPrefix(prefix) == true }
    }

    // MARK: Detail

    func testDetailShowsEveryWindowWithPaceForecastScheduleAccountAndActions() async throws {
        let window = try hostWindow(try Self.detail(Self.pacedSource))
        var seen: [String] = []
        let checks: [(String, (NSObject) -> Bool)] = [
            ("session pace", Self.labelled(prefix: "Session, 75%, remaining")),
            ("fourth window", Self.labelled(prefix: "Opus, 95%, remaining")),
            ("reset schedule", { $0.accessibilityLabel?.hasPrefix("Monthly") == true && $0.accessibilityLabel?.contains("Jan 20") == true }),
            ("account label", Self.labelled(prefix: "Account, Claude Max")),
            ("plan", Self.labelled(prefix: "Plan, Max")),
            ("pin action", { $0.accessibilityLabel == "Pin to Sidebar" }),
            ("new chat action", { $0.accessibilityLabel == "New Chat with Claude" }),
            ("hide action", { $0.accessibilityLabel == "Hide from Insights" }),
        ]
        for (name, match) in checks {
            _ = try await requireElementScrolling(in: window, "No \(name)", where: match)
            seen += HostedAccessibility.labels(in: window)
        }
        let labels = seen.joined(separator: "\n")
        for expected in [
            "Pace, 15% under", "Lasts through reset", "Burn, 0.62×", "Budget, 25%/hr",
            "Weekly, 30%, remaining", "Pace, 6% over", "Empty 5h early", "Burn, 1.10×", "Budget, 12%/day",
            // Clock times end in a narrow no-break space before AM/PM, so the expectations stop at the minutes.
            "Monthly, 90%, remaining", "Resets Jan 20 at 12:00", "Session, 75%, remaining, Resets Tue 3:00", "As of Tue 12:00", "Updated 12 min. ago", "Last checked",
        ] {
            XCTAssertTrue(labels.contains(expected), "Missing \(expected) in:\n\(labels)")
        }
        XCTAssertFalse(labels.contains("Stale"), labels)
        attachHostedScreenshot(window, name: "quota-detail-paced")
    }

    func testWindowsWithoutPaceShowNoPaceLine() throws {
        let windows = try Self.quotaWindowsView(Self.plainSource)
        let window = try hostWindow(List { windows })
        let labels = HostedAccessibility.labels(in: window).joined(separator: "\n")
        XCTAssertTrue(labels.contains("60%, remaining"), labels)
        XCTAssertTrue(labels.contains("Resets"), labels)
        for absent in ["Burn", "Pace", "Lasts through reset", "Budget", "Refresh for pace"] {
            XCTAssertFalse(labels.contains(absent), "\(absent) shown without a server pace:\n\(labels)")
        }
    }

    func testWindowsMarkAStaleFetch() throws {
        let windows = try Self.quotaWindowsView(Self.plainSource, referenceDate: Self.now.addingTimeInterval(3 * 3600))
        let window = try hostWindow(List { windows })
        let labels = HostedAccessibility.labels(in: window).joined(separator: "\n")
        XCTAssertTrue(labels.contains("Stale"), labels)
        XCTAssertTrue(labels.contains("Updated 3 hr. ago"), labels)
    }

    /// TAL-45: a capped credit account reads the server percent with its remaining amount and usage of the cap; an
    /// uncapped one reads only the amount it has, with no meter.
    func testCreditsShowTheServerPercentWithRemainingUsageAndCap() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        var body = try XCTUnwrap(JSONSerialization.jsonObject(
            with: Data(contentsOf: root.appendingPathComponent("contracts/fixtures/provider-quotas.json"))
        ) as? [String: Any])
        body["sources"] = (body["sources"] as? [[String: Any]])?.filter { $0["provider_id"] as? String == "openrouter" }
        let capped = try XCTUnwrap(String(data: JSONSerialization.data(withJSONObject: body), encoding: .utf8))
        func uncapped(_ quota: String) -> String {
            """
            {"version": 1, "scope_id": "qscope_test", "profile_id": "default", "sources": [{
              "source_id": "qsrc_credits", "provider_id": "openrouter", "provider_label": "OpenRouter", "supported": true,
              "status": "available", "windows": [], "quota": \(quota)}]}
            """
        }
        let fixtureTime = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-09-28T08:05:00Z"))
        let cases = [
            ("capped", capped, "Credits, 62.5%, remaining, $12.50 remaining, $7.50 used of $20.00"),
            ("remaining-only", uncapped(#"{"limit_remaining": 12.5, "usage": null, "limit": null, "currency": "USD", "is_capped": false, "percent_used": null, "percent_remaining": null, "over_limit": false}"#), "$12.50 remaining"),
            ("usage-only", uncapped(#"{"limit_remaining": null, "usage": 7.5, "limit": null, "currency": "USD", "is_capped": false, "percent_used": null, "percent_remaining": null, "over_limit": false}"#), "$7.50 used"),
        ]
        for (name, json, expected) in cases {
            let windows = try Self.quotaWindowsView(json, referenceDate: fixtureTime)
            let window = try hostWindow(List { windows })
            let labels = HostedAccessibility.labels(in: window)
            XCTAssertTrue(labels.contains(expected), "\(name): missing \(expected) in:\n\(labels.joined(separator: "\n"))")
            if name != "capped" {
                XCTAssertFalse(labels.contains { $0.contains("%") }, "\(name): a percent without a cap:\n\(labels.joined(separator: "\n"))")
            }
            attachHostedScreenshot(window, name: "quota-credits-\(name)")
        }
    }

    func testDetailPinActionReflectsTheSlots() throws {
        let pinned = try hostWindow(try Self.detail(Self.plainSource, isPinned: true))
        XCTAssertTrue(HostedAccessibility.labels(in: pinned).contains("Unpin from Sidebar"))
        pinned.isHidden = true
        let full = try hostWindow(try Self.detail(Self.plainSource, isPinned: false, canPin: false))
        let pin = try XCTUnwrap(HostedAccessibility.element(in: full, label: "Pin to Sidebar"))
        XCTAssertTrue(pin.accessibilityTraits.contains(.notEnabled), "Both slots held must disable pinning")
    }

    // MARK: Screen

    /// The Insights screen against the fixture server: Quotas opens on every account's windows and a row pushes the
    /// account's detail; Usage holds the stat grid and the three charts.
    func testInsightsOpensOnQuotaRowsAndUsageHoldsTheAnalytics() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window, label: "Insights"))

        let rowID = "provider-quota-row-ui-fixture-source"
        _ = try await requireElement(in: window, "No quota row") { HostedAccessibility.identifier(of: $0) == rowID }
        _ = try await requireElement(in: window, "No inline forecast") { $0.accessibilityLabel?.contains("Lasts through reset") == true }
        _ = try await requireElement(in: window, "No inline weekly forecast") { $0.accessibilityLabel?.contains("Empty 5h early") == true }
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Loading analytics…"), "Usage content must stay off the Quotas tab")
        attachHostedScreenshot(window, name: "insights-quotas-tab")

        HostedAccessibility.activate(try await requireElement(in: window, label: "Usage"))
        var seen: [String] = []
        let checks: [(String, (NSObject) -> Bool)] = [
            ("sessions stat", Self.labelled(prefix: "Sessions, ")),
            ("cost stat", { $0.accessibilityLabel?.hasPrefix("Estimated cost, ") == true }),
            ("total tokens stat", Self.labelled(prefix: "Total tokens, ")),
            ("cache hit stat", Self.labelled(prefix: "Cache hit rate, ")),
            ("daily chart", Self.identified("insights-daily-chart")),
            ("model share row", { $0.accessibilityLabel?.contains("fixture-model") == true && $0.accessibilityLabel?.contains("% share") == true }),
            ("weekday peak", Self.labelled(prefix: "Peak Tue · 9 sessions")),
            ("weekday chart", Self.identified("insights-weekday-chart")),
            ("hour chart", Self.identified("insights-hour-chart")),
        ]
        for (name, match) in checks {
            _ = try await requireElementScrolling(in: window, "No \(name)", where: match)
            seen += HostedAccessibility.labels(in: window)
            if name == "cost stat" {
                let cost = try XCTUnwrap(HostedAccessibility.elements(in: window).first { $0.accessibilityLabel?.hasPrefix("Estimated cost, ") == true })
                XCTAssertEqual(cost.accessibilityValue, "$5.7244")
            }
            if name == "daily chart" { attachHostedScreenshot(window, name: "insights-usage-analytics") }
        }
        let labels = seen.joined(separator: "\n")
        XCTAssertFalse(labels.contains("Lasts through reset"), "Quota detail must stay off the Usage tab")
        attachHostedScreenshot(window, name: "insights-usage-activity")

        HostedAccessibility.activate(try await requireElement(in: window, label: "Quotas"))
        HostedAccessibility.activate(try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == rowID })
        _ = try await requireElement(in: window, "Tapping an account did not open the detail") { $0.accessibilityLabel == "Reset schedule" }
        _ = try await requireElementScrolling(in: window, "No account section") { $0.accessibilityLabel?.hasPrefix("Account, Fixture Account") == true }
        _ = try await requireElementScrolling(in: window, "No pin action") { $0.accessibilityLabel == "Pin to Sidebar" }
        attachHostedScreenshot(window, name: "insights-quota-detail")
    }

    // MARK: Daily chart

    /// A `daily_tokens` series with each row's figures distinct, as the server sends it: oldest first.
    static func dailySeries(_ dates: [String]) throws -> [InsightsDailyToken] {
        let rows = dates.enumerated().map { index, date in
            #"{"date": "\#(date)", "input_tokens": \#(1_000 * (index + 1)), "output_tokens": \#(100 * (index + 1)), "cache_read_tokens": \#(10 * (index + 1)), "sessions": \#(index + 1), "cost": \#(Double(index + 1) / 4)}"#
        }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let response = try decoder.decode(InsightsResponse.self, from: Data(#"{"daily_tokens": [\#(rows.joined(separator: ","))]}"#.utf8))
        return try XCTUnwrap(response.dailyTokens)
    }

    /// `count` consecutive server days from 2030-01-01.
    static func consecutiveDays(_ count: Int) throws -> [String] {
        let first = try XCTUnwrap(insightsCalendarDay("2030-01-01"))
        return try (0..<count).map { insightsDayText(try XCTUnwrap(Calendar.current.date(byAdding: .day, value: $0, to: first))) }
    }

    /// VoiceOver's chart detail holds a year's every row as its own bar, in server order, read with that row's figures.
    func testChartDescriptorReadsEveryRowWithItsOwnFigures() throws {
        let days = try Self.dailySeries(try Self.consecutiveDays(365))
        let descriptor = InsightsDailyChart.chartDescriptor(days: days, metric: .tokens, monthly: false, locale: Self.enUS)
        let points = try XCTUnwrap(descriptor.series.first?.dataPoints)

        XCTAssertEqual(points.map(\.xValue.__number), days.compactMap { $0.day?.timeIntervalSince1970 })
        XCTAssertEqual(points.map { $0.yValue?.__number }, days.map { Double($0.totalTokens) })
        XCTAssertEqual(points[1].label, "2,000 input, 200 output, 20 cache read, 2 sessions, $0.5000")
    }

    /// A descriptor VoiceOver already holds follows the chart when its metric or data changes.
    func testChartDescriptorFollowsTheChartItDescribes() throws {
        let days = try Self.dailySeries(try Self.consecutiveDays(3))
        let held = InsightsDailyChart.chartDescriptor(days: days, metric: .tokens, monthly: false, locale: Self.enUS)
        let current = InsightsDailyChart.chartDescriptor(days: Array(days.prefix(2)), metric: .cost, monthly: false, locale: Self.enUS)

        InsightsChartAccessibility { current }.updateChartDescriptor(held)

        XCTAssertEqual(held.title, current.title)
        XCTAssertEqual(held.series.first?.name, "Cost")
        XCTAssertEqual(held.series.first?.dataPoints.map { $0.yValue?.__number }, [0.25, 0.5])
    }

    /// Pressing anywhere on a bar reads that bar's row, never the neighbour whose start is nearer the touch.
    func testSelectingABarReadsTheRowItLandsOn() throws {
        let days = try Self.dailySeries(["2030-01-01", "2030-01-02", "2030-01-03"])
        let start = try XCTUnwrap(days[1].day)
        for hours in [0.0, 6, 13, 23.5] {
            let row = InsightsDailyChart.row(at: start.addingTimeInterval(hours * 3600), in: days, monthly: false)
            XCTAssertEqual(row?.date, "2030-01-02", "\(hours) h into the bar")
        }

        // Month buckets are dated by their first day in the range, so the first can start mid-month.
        let months = try Self.dailySeries(["2030-03-15", "2030-04-01"])
        let lateMarch = try XCTUnwrap(insightsCalendarDay("2030-03-28"))
        XCTAssertEqual(InsightsDailyChart.row(at: lateMarch, in: months, monthly: true)?.date, "2030-03-15")
    }

    // MARK: Source routes

    /// A widget link or pinned row pushes the account once above the current screen, and Back returns there (TAL-1887).
    func testSourceRoutesPushTheDetailOnceAndBackReturnsToThePreviousScreen() async throws {
        let sourceID = "ui-fixture-source"
        let defaults = UserDefaults.standard
        defaults.set(sourceID, forKey: ProviderQuotaSidebarSettings.firstSourceKey)
        addTeardownBlock { UserDefaults.standard.removeObject(forKey: ProviderQuotaSidebarSettings.firstSourceKey) }
        let fixture = try FixtureApp(for: self)
        // A widget link that opens the app cold.
        fixture.pendingDestination = .providers(sourceID)
        let window = try hostWindow(fixture.sessionList())
        let quotasRoot: (NSObject) -> Bool = Self.identified("provider-quota-row-\(sourceID)")
        let usageRoot: (NSObject) -> Bool = Self.labelled(prefix: "Sessions, ")
        let chatsRoot: (NSObject) -> Bool = { $0.accessibilityLabel == "Select model" }

        func showsDetail() -> Bool {
            window.navigationStacks.contains { $0.viewControllers.count > 1 }
                && HostedAccessibility.element(in: window, label: "Reset schedule") != nil
        }
        func assertOpensThenBackReturns(
            _ route: String, to previous: @escaping (NSObject) -> Bool, line: UInt = #line
        ) async throws {
            let opened = await awaitCondition(showsDetail)
            XCTAssertTrue(opened, "\(route) did not open the detail", line: line)
            let stack = try XCTUnwrap(window.navigationStacks.first { $0.viewControllers.count > 1 }, line: line)
            stack.popViewController(animated: false)
            _ = try await requireElement(in: window, "\(route): Back did not return to the previous screen", line: line, where: previous)
            // A replayed route pushes as the previous screen reappears; read once that screen has committed.
            commitDisplay(of: window)
            XCTAssertFalse(showsDetail(), "\(route): Back pushed the detail again", line: line)
        }

        try await assertOpensThenBackReturns("Cold widget link", to: chatsRoot)

        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window, where: Self.identified("app-sidebar-quota-\(sourceID)")))
        try await assertOpensThenBackReturns("Pinned row", to: chatsRoot)
        attachHostedScreenshot(window, name: "chat-after-back")

        // The screen that used to trap the user still reaches the sidebar and another section.
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window, label: "Insights"))
        _ = try await requireElement(in: window, "The sidebar did not reach Insights", where: quotasRoot)

        // A link from Insights asking for a refresh, as ContentView routes it; Insights stays on its Usage tab.
        HostedAccessibility.activate(try await requireElement(in: window, label: "Usage"))
        _ = try await requireElement(in: window, "Usage did not load", where: usageRoot)
        defaults.set(sourceID, forKey: ProviderQuotaWidgetLaunchAction.pendingRefreshSourceKey)
        fixture.pendingDestination = .providers(sourceID)
        try await assertOpensThenBackReturns("Widget link from Usage", to: usageRoot)
        let refreshed = await awaitCondition { UITestFixtureURLProtocol.targetedQuotaReads.withLock { $0 == [sourceID] } }
        XCTAssertTrue(refreshed, "The widget link did not refresh its account")

        // The same account again, from the Quotas tab; the refresh never replays.
        HostedAccessibility.activate(try await requireElement(in: window, label: "Quotas"))
        _ = try await requireElement(in: window, "Quotas did not return", where: quotasRoot)
        fixture.pendingDestination = .providers(sourceID)
        try await assertOpensThenBackReturns("Repeated widget link", to: quotasRoot)
        XCTAssertEqual(UITestFixtureURLProtocol.targetedQuotaReads.withLock { $0 }, [sourceID],
                       "The refresh must run once and never replay on Back")
    }
}
