import Foundation
import XCTest
@testable import TalariaKit

@MainActor
final class ServerSettingsStoreTests: XCTestCase {
    private let initial = #"{"agent_approvals":true,"x_search_provider":"auto","update_channel":"stable","max_tokens":8192,"bot_name":"Hermes"}"#

    private func store(acceptsToolsets: Bool = false, _ handler: @escaping (DeferredMockURLProtocol) -> Void) -> ServerSettingsStore {
        ServerSettingsStore(client: deferredClient { request in
            if !acceptsToolsets, request.request.url?.path == "/api/toolsets/defaults" {
                request.complete(withJSON: "{}", statusCode: 404)
            } else {
                handler(request)
            }
        })
    }

    /// TAL-3122: a source's display mode moves at once, tells the session list before and after its write, and rolls
    /// back when the server refuses it.
    func testSidebarSourceDisplayRefusalRollsBackTheOptimisticMode() async throws {
        let sources = String(decoding: try sharedContractFixture("sidebar-sources"), as: UTF8.self)
        let writes = DeferredRequests()
        let arrived = expectation(description: "Settings POST reached the transport")
        let model = store { request in
            switch (request.request.httpMethod, request.request.url?.path) {
            case ("GET", "/api/settings"): request.complete(withJSON: sources)
            case ("POST", "/api/settings"):
                _ = writes.append(request)
                arrived.fulfill()
            default: request.complete(withJSON: "{}", statusCode: 404)
            }
        }
        await model.loadIfNeeded()
        let changes = LockedTestValue<[SidebarSourceDisplayChange]>([])
        let observer = NotificationCenter.default.addObserver(
            forName: .talariaSidebarSourceDisplayChanged, object: nil, queue: nil
        ) { notification in
            guard let change = notification.userInfo?[SidebarSourceDisplayChange.userInfoKey] as? SidebarSourceDisplayChange
            else { return }
            changes.value.append(change)
        }
        defer { NotificationCenter.default.removeObserver(observer) }
        func cowtailMode() -> SidebarSourceDisplayMode? { model.settings?.sidebarSources?.first { $0.id == "source:cowtail" }?.mode }
        XCTAssertEqual(cowtailMode(), .grouped)

        let write = model.setSidebarSourceDisplay(sourceID: "source:cowtail", mode: .hidden)
        XCTAssertEqual(cowtailMode(), .hidden, "The picker moves before any server response")
        XCTAssertEqual(model.settings?.sidebarSourceDisplay?["source:cowtail"], .hidden)
        let announced = try XCTUnwrap(changes.value.first)
        XCTAssertEqual(changes.value, [.init(sourceID: "source:cowtail", mode: .hidden, title: "Cowtail", settled: false,
                                             writeID: announced.writeID)])
        await fulfillment(of: [arrived], timeout: 10)
        let post = writes.request(at: 0)
        post.complete(withJSON: #"{"error":"Invalid source"}"#, statusCode: 400)
        await write.value

        let body = try JSONDecoder().decode([String: JSONValue].self, from: XCTUnwrap(apiTestBodyData(from: post.request)))
        XCTAssertEqual(body, ["sidebar_source_display": .object(["source:cowtail": .string("hidden")])])
        XCTAssertEqual(cowtailMode(), .grouped, "A refused choice rolls back to the server's mode")
        XCTAssertNotNil(model.errorMessage)
        XCTAssertEqual(changes.value.last, .init(sourceID: "source:cowtail", mode: .hidden, title: "Cowtail", settled: true,
                                                 writeID: announced.writeID), "Both notices name the same write")
    }

    func testToolsetRefusalRollsBackTheOptimisticToggle() async throws {
        try await assertToolsetWrite(refused: true)
    }

    func testToolsetTimeoutReadsBackWithoutReplayingTheToggle() async throws {
        try await assertToolsetWrite(refused: false)
    }

    private func assertToolsetWrite(refused: Bool) async throws {
        let initialCatalog = String(decoding: try sharedContractFixture("toolsets"), as: UTF8.self)
        var saved = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(initialCatalog.utf8)) as? [String: Any])
        var rows = try XCTUnwrap(saved["toolsets"] as? [[String: Any]])
        let index = try XCTUnwrap(rows.firstIndex { $0["name"] as? String == "web" })
        rows[index]["selected"] = true
        rows[0]["can_deselect"] = true
        saved["toolsets"] = rows
        saved["selected_toolsets"] = ["file", "web"]
        saved["default_toolsets"] = ["file", "web"]
        let savedCatalog = String(decoding: try JSONSerialization.data(withJSONObject: saved), as: UTF8.self)
        let reads = LockedTestValue(0)
        let writes = DeferredRequests()
        let arrived = expectation(description: "Toolset PUT reached the transport")
        let model = store(acceptsToolsets: true) { request in
            switch (request.request.httpMethod, request.request.url?.path) {
            case ("GET", "/api/settings"): request.complete(withJSON: "{}")
            case ("GET", "/api/toolsets/defaults"):
                reads.value += 1
                request.complete(withJSON: reads.value == 1 ? initialCatalog : savedCatalog)
            case ("PUT", "/api/toolsets/defaults"):
                _ = writes.append(request)
                arrived.fulfill()
            case ("GET", "/api/settings/overview"):
                // The server counts web once a read shows the timed-out write was stored.
                request.complete(withJSON: #"{"tools_enabled":\#(reads.value >= 2 ? 2 : 1)}"#)
            default:
                request.complete(withJSON: "{}", statusCode: 404)
            }
        }
        await model.loadIfNeeded()
        await model.loadOverview()
        let web = try XCTUnwrap(model.toolsetCatalog?.toolsets.first { $0.name == "web" })
        XCTAssertFalse(model.isToolsetEnabled(web))
        XCTAssertEqual(model.overview?.toolsEnabled, 1)
        let write = model.setToolsetDefault(name: web.name, enabled: true)
        XCTAssertTrue(model.isToolsetEnabled(web), "The toggle moves before any server response")
        XCTAssertEqual(model.overview?.toolsEnabled, 2, "The Settings root's Tools count moves with the toggle")
        await fulfillment(of: [arrived], timeout: 10)
        guard writes.count == 1 else { return XCTFail("Expected one toolset write") }
        let put = writes.request(at: 0)
        if refused {
            put.complete(withJSON: #"{"error":"Owner only"}"#, statusCode: 403)
        } else {
            put.fail(with: URLError(.timedOut))
        }
        await write.value
        let body = try JSONDecoder().decode([String: JSONValue].self, from: XCTUnwrap(apiTestBodyData(from: put.request)))
        XCTAssertEqual(body, ["name": .string("web"), "enabled": .bool(true)])
        let confirmed = try XCTUnwrap(model.toolsetCatalog?.toolsets.first { $0.name == "web" })
        XCTAssertEqual(model.isToolsetEnabled(confirmed), !refused)
        XCTAssertEqual(model.overview?.toolsEnabled, refused ? 1 : 2, "The count rolls back or converges on the server's")
        XCTAssertNotNil(model.errorMessage)
        XCTAssertEqual(reads.value, refused ? 1 : 2)
        XCTAssertEqual(writes.count, 1)
    }

    func testToolsCountFollowsTheLatestChoiceUntilTheServerCountsIt() async throws {
        let catalog = String(decoding: try sharedContractFixture("toolsets"), as: UTF8.self)
        var saved = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(catalog.utf8)) as? [String: Any])
        var rows = try XCTUnwrap(saved["toolsets"] as? [[String: Any]])
        rows[try XCTUnwrap(rows.firstIndex { $0["name"] as? String == "web" })]["selected"] = true
        saved["toolsets"] = rows
        let webOn = String(decoding: try JSONSerialization.data(withJSONObject: saved), as: UTF8.self)
        // The fixture has file on and web off; the server counts web once a write turns it on.
        let overviews = LockedTestValue([#"{"tools_enabled":1,"update_pending":true}"#, nil, #"{"tools_enabled":2}"#])
        let writes = DeferredRequests()
        let model = store(acceptsToolsets: true) { request in
            switch (request.request.httpMethod, request.request.url?.path) {
            case ("GET", "/api/settings"), ("POST", "/api/settings"): request.complete(withJSON: self.initial)
            case ("GET", "/api/toolsets/defaults"): request.complete(withJSON: catalog)
            case ("PUT", "/api/toolsets/defaults"): _ = writes.append(request)
            case ("GET", "/api/settings/overview"):
                let answer = overviews.value.isEmpty ? nil : overviews.value.removeFirst()
                request.complete(withJSON: answer ?? "{}", statusCode: answer == nil ? 503 : 200)
            default: request.complete(withJSON: "{}", statusCode: 404)
            }
        }
        await model.loadIfNeeded()
        await model.loadOverview()
        XCTAssertEqual(model.overview?.toolsEnabled, 1)

        // On, then off before the first write answers; the server refuses the first and accepts the second.
        let on = model.setToolsetDefault(name: "web", enabled: true)
        XCTAssertEqual(model.overview?.toolsEnabled, 2, "The count moves with the switch")
        let off = model.setToolsetDefault(name: "web", enabled: false)
        XCTAssertEqual(model.overview?.toolsEnabled, 1)
        try await waitUntil { writes.count >= 1 }
        writes.request(at: 0).complete(withJSON: #"{"error":"Owner only"}"#, statusCode: 403)
        await on.value
        XCTAssertEqual(model.overview?.toolsEnabled, 1, "A refused earlier write leaves the count on the latest choice")
        try await waitUntil { writes.count >= 2 }
        writes.request(at: 1).complete(withJSON: catalog)
        await off.value
        XCTAssertEqual(model.overview?.toolsEnabled, 1)

        // An accepted write keeps counting while the next read fails, and a confirming read replaces it.
        let accepted = model.setToolsetDefault(name: "web", enabled: true)
        try await waitUntil { writes.count >= 3 }
        writes.request(at: 2).complete(withJSON: webOn)
        await accepted.value
        XCTAssertEqual(model.overview?.toolsEnabled, 2)
        await model.loadOverview()
        XCTAssertEqual(model.overview?.toolsEnabled, 2, "A failed read keeps the accepted count")
        await model.loadOverview()
        XCTAssertEqual(model.overview?.toolsEnabled, 2, "The server's count replaces the choice, never adds to it")

        // Turning update checks off clears the Update chip at once.
        XCTAssertNotEqual(model.overview?.updatePending, false)
        let checksOff = model.setCheckForUpdates(false)
        XCTAssertEqual(model.overview?.updatePending, false)
        await checksOff.value
    }

    func testShowsToolsUsesServerOverviewWhenPresentAndFallsBackForOlderServers() async {
        // Server reports shows_tools: false -> hides Tools without loading settings or toolsets,
        // and still hides Tools even if settings are later loaded.
        let hidePaths = LockedTestValue(Set<String>())
        let hiddenStore = store(acceptsToolsets: true) { request in
            let path = request.request.url?.path ?? ""
            hidePaths.value.insert(path)
            switch path {
            case "/api/settings/overview": request.complete(withJSON: #"{"shows_tools":false}"#)
            case "/api/settings": request.complete(withJSON: #"{"agent_approvals":true}"#)
            default: request.complete(withJSON: "{}", statusCode: 404)
            }
        }
        await hiddenStore.loadOverview()
        XCTAssertFalse(hiddenStore.showsTools, "shows_tools: false must hide Tools without loading /api/settings or /api/toolsets/defaults")
        XCTAssertEqual(hidePaths.value, ["/api/settings/overview"])
        await hiddenStore.loadIfNeeded()
        XCTAssertFalse(hiddenStore.showsTools, "Server-owned shows_tools: false takes precedence over loaded settings")

        // Server reports shows_tools: true -> shows Tools even when /api/settings omits agent_approvals and toolsets 404.
        let shownStore = store { request in
            switch request.request.url?.path {
            case "/api/settings/overview": request.complete(withJSON: #"{"shows_tools":true}"#)
            case "/api/settings": request.complete(withJSON: "{}")
            default: request.complete(withJSON: "{}", statusCode: 404)
            }
        }
        await shownStore.loadIfNeeded()
        await shownStore.loadOverview()
        XCTAssertTrue(shownStore.showsTools, "Server-owned shows_tools: true takes precedence when present")

        // Older server omits shows_tools -> falls back to unloaded default (true), then loaded settings/toolsets.
        let legacyStore = store { request in
            switch request.request.url?.path {
            case "/api/settings/overview": request.complete(withJSON: #"{"update_pending":false}"#)
            case "/api/settings": request.complete(withJSON: "{}")
            default: request.complete(withJSON: "{}", statusCode: 404)
            }
        }
        await legacyStore.loadOverview()
        XCTAssertTrue(legacyStore.showsTools, "An older server without shows_tools keeps Tools visible before settings load")
        await legacyStore.loadIfNeeded()
        XCTAssertFalse(legacyStore.showsTools, "An older server without shows_tools falls back to loaded settings/toolsets")
    }

    private enum Choice: CaseIterable {
        case approval, xSearchProvider, channel, maximum, noLimit, botName, continueChats, toolLookups, callDetails, currentCall, thinkingSound, titleTiming
        var key: String {
            switch self {
            case .botName: "bot_name"
            case .continueChats: "continue_interrupted_chats"
            case .toolLookups: "show_tool_lookups"
            case .callDetails: "activity_call_details"
            case .currentCall: "live_activity_current_tool"
            case .thinkingSound: "talk_thinking_sound"
            case .approval: "agent_approvals"
            case .xSearchProvider: "x_search_provider"
            case .channel: "update_channel"
            case .maximum, .noLimit: "max_tokens"
            case .titleTiming: "auto_title_timing"
            }
        }
        var chosen: JSONValue {
            switch self {
            case .botName: .string("Assistant")
            case .continueChats, .toolLookups: .bool(true)
            case .approval, .callDetails, .currentCall, .thinkingSound: .bool(false)
            case .xSearchProvider: .string("xai-oauth")
            case .channel: .string("nightly")
            case .titleTiming: .string("on_send")
            case .maximum: .number(4096)
            case .noLimit: .null
            }
        }
        @MainActor
        func value(_ store: ServerSettingsStore) -> JSONValue {
            switch self {
            case .botName: .string(store.settings?.botName ?? "")
            case .continueChats: .bool(store.settings?.continueInterruptedChats ?? false)
            case .toolLookups: .bool(store.settings?.toolCallSettings[.showToolLookups] ?? false)
            case .callDetails: .bool(store.settings?.activityCallDetails ?? true)
            case .currentCall: .bool(store.settings?.liveActivityCurrentTool ?? true)
            case .thinkingSound: .bool(store.settings?.talkThinkingSound ?? true)
            case .approval: .bool(store.settings?.agentApprovals ?? false)
            case .xSearchProvider: .string(store.settings?.xSearchProvider?.rawValue ?? "")
            case .channel: .string(store.settings?.updateChannel ?? "")
            case .titleTiming: .string(store.settings?.autoTitleTiming?.rawValue ?? "")
            case .maximum, .noLimit: store.settings?.maxTokens.map { .number(Double($0)) } ?? .null
            }
        }
        @MainActor
        func write(_ store: ServerSettingsStore) -> Task<Void, Never> {
            switch self {
            case .botName: store.setBotName("Assistant")
            case .continueChats: store.setContinueInterruptedChats(true)
            case .toolLookups: store.setToolCallSetting(.showToolLookups, true)
            case .callDetails: store.setActivityCallDetails(false)
            case .currentCall: store.setLiveActivityCurrentTool(false)
            case .thinkingSound: store.setTalkThinkingSound(false)
            case .approval: store.setAgentApprovals(false)
            case .xSearchProvider: store.setXSearchProvider(.xaiOAuth)
            case .channel: store.setUpdateChannel("nightly")
            case .titleTiming: store.setAutoTitleTiming(.onSend)
            case .maximum: store.setMaxTokensText("4096")!
            case .noLimit: store.setMaxTokensText("")!
            }
        }
    }

    func testTypedWritesShowImmediatelyConfirmRollBackOrReconcileWithoutReplay() async throws {
        for choice in Choice.allCases {
            for outcome in ["saved", "refused", "lost-saved", "lost-unsaved"] {
                let requests = DeferredRequests()
                let payload = LockedTestValue(initial)
                let posted = expectation(description: "\(choice)-\(outcome) write reached transport")
                let model = store { request in
                    XCTAssertEqual(request.request.url?.path, "/api/settings")
                    if request.request.httpMethod == "POST" {
                        _ = requests.append(request)
                        posted.fulfill()
                    } else { request.complete(withJSON: payload.value) }
                }
                await model.loadIfNeeded()
                let original = choice.value(model)
                let write = choice.write(model)
                XCTAssertEqual(choice.value(model), choice.chosen, "The visible value changes before any response")
                await fulfillment(of: [posted], timeout: 10)
                let request = requests.request(at: 0)
                let sent = try JSONDecoder().decode([String: JSONValue].self, from: XCTUnwrap(apiTestBodyData(from: request.request)))
                XCTAssertEqual(sent, [choice.key: choice.chosen], "Every write sends just its field, including explicit null")
                if outcome == "saved" || outcome == "lost-saved" {
                    var saved = try JSONDecoder().decode([String: JSONValue].self, from: Data(initial.utf8))
                    saved[choice.key] = choice.chosen
                    payload.value = String(decoding: try JSONEncoder().encode(saved), as: UTF8.self)
                }
                switch outcome {
                case "saved": request.complete(withJSON: payload.value)
                case "refused": request.complete(withJSON: #"{"error":"Owner only"}"#, statusCode: 403)
                default: request.fail(with: URLError(.timedOut))
                }
                await write.value
                XCTAssertEqual(choice.value(model), outcome == "saved" || outcome == "lost-saved" ? choice.chosen : original)
                XCTAssertEqual(requests.count, 1, "Unknown outcomes must never replay a save")
                XCTAssertEqual(model.errorMessage == nil, outcome == "saved")
            }
        }
    }

    func testQueuedWritesRetainNewerChoicesAndRefreshWaitsForTheQueue() async throws {
        let requests = DeferredRequests()
        let reads = LockedTestValue(0)
        let arrived = (0..<3).map { expectation(description: "write \($0)") }
        let model = store { request in
            if request.request.httpMethod == "POST" {
                let count = requests.append(request)
                arrived[count - 1].fulfill()
            } else {
                reads.value += 1
                request.complete(withJSON: self.initial)
            }
        }
        await model.loadIfNeeded()
        await model.loadIfNeeded()
        XCTAssertEqual(reads.value, 1, "Settings pages share one initial read")
        let first = model.setAgentApprovals(false)
        let second = model.setUpdateChannel("nightly")
        let third = model.setAgentApprovals(true)
        let refresh = Task { await model.load() }
        await fulfillment(of: [arrived[0]], timeout: 10)
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(reads.value, 1)
        requests.request(at: 0).complete(withJSON: #"{"agent_approvals":false,"update_channel":"stable"}"#)
        await first.value
        XCTAssertEqual(model.settings?.agentApprovals, true)
        XCTAssertEqual(model.settings?.updateChannel, "nightly")
        await fulfillment(of: [arrived[1]], timeout: 10)
        requests.request(at: 1).complete(withJSON: #"{"agent_approvals":false,"update_channel":"nightly"}"#)
        await second.value
        XCTAssertEqual(model.settings?.agentApprovals, true)
        await fulfillment(of: [arrived[2]], timeout: 10)
        requests.request(at: 2).complete(withJSON: #"{"agent_approvals":true,"update_channel":"nightly"}"#)
        await third.value
        await refresh.value
        XCTAssertEqual(reads.value, 2)
        XCTAssertEqual(model.settings?.updateChannel, "stable", "An explicit read converges on the server")
    }

    func testFailedReconciliationRetainsChoiceUntilAReadSucceedsAndInvalidInputNeverWrites() async throws {
        let online = LockedTestValue(true)
        let posts = LockedTestValue(0)
        let model = store { request in
            if request.request.httpMethod == "POST" {
                posts.value += 1
                online.value = false
                request.fail(with: URLError(.timedOut))
            } else if online.value { request.complete(withJSON: self.initial) }
            else { request.fail(with: URLError(.notConnectedToInternet)) }
        }
        await model.loadIfNeeded()
        XCTAssertNil(model.setMaxTokensText("12oops"))
        XCTAssertEqual(model.settings?.maxTokens, 8192)
        XCTAssertEqual(posts.value, 0)
        await model.setUpdateChannel("nightly").value
        XCTAssertEqual(model.settings?.updateChannel, "nightly")
        XCTAssertNotNil(model.errorMessage)
        online.value = true
        await model.load()
        XCTAssertEqual(model.settings?.updateChannel, "stable")
        XCTAssertEqual(posts.value, 1)
    }

    /// TAL-3126: Agent update channel writes optimistically, keeps server channel metadata on confirmation, and rolls back on refusal.
    func testSetAgentUpdateChannelUpdatesOptimisticallyAndRollsBackOnRefusal() async throws {
        let initial = #"{"agent_update_channel":"stable","agent_update_channels":["stable","canary","main"],"agent_channel_selectable":true}"#
        let confirmed = #"{"agent_update_channel":"canary","agent_update_channels":["stable","canary","main"],"agent_channel_selectable":true}"#
        let writes = DeferredRequests()
        let firstWrite = expectation(description: "First agent channel POST arrived")
        let secondWrite = expectation(description: "Second agent channel POST arrived")
        let model = store { request in
            switch (request.request.httpMethod, request.request.url?.path) {
            case ("GET", "/api/settings"): request.complete(withJSON: initial)
            case ("POST", "/api/settings"):
                let count = writes.append(request)
                if count == 1 { firstWrite.fulfill() } else if count == 2 { secondWrite.fulfill() }
            default: request.complete(withJSON: "{}", statusCode: 404)
            }
        }
        await model.loadIfNeeded()
        XCTAssertEqual(model.settings?.agentUpdateChannel, "stable")
        XCTAssertEqual(model.settings?.agentUpdateChannels, ["stable", "canary", "main"])
        XCTAssertEqual(model.settings?.agentChannelSelectable, true)

        let accept = model.setAgentUpdateChannel("canary")
        XCTAssertEqual(model.settings?.agentUpdateChannel, "canary")
        await fulfillment(of: [firstWrite], timeout: 10)
        let firstPost = writes.request(at: 0)
        firstPost.complete(withJSON: confirmed)
        await accept.value
        let firstBody = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(apiTestBodyData(from: firstPost.request)))
        XCTAssertEqual(firstBody, ["agent_update_channel": "canary"])
        XCTAssertEqual(model.settings?.agentUpdateChannel, "canary")
        XCTAssertEqual(model.settings?.agentUpdateChannels, ["stable", "canary", "main"])
        XCTAssertEqual(model.settings?.agentChannelSelectable, true)
        XCTAssertNil(model.errorMessage)

        let refuse = model.setAgentUpdateChannel("main")
        XCTAssertEqual(model.settings?.agentUpdateChannel, "main")
        await fulfillment(of: [secondWrite], timeout: 10)
        let secondPost = writes.request(at: 1)
        secondPost.complete(withJSON: #"{"error":"Agent update channel cannot be changed for this installation."}"#, statusCode: 409)
        await refuse.value
        let secondBody = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(apiTestBodyData(from: secondPost.request)))
        XCTAssertEqual(secondBody, ["agent_update_channel": "main"])
        XCTAssertEqual(model.settings?.agentUpdateChannel, "canary")
        XCTAssertNotNil(model.errorMessage)
    }

    func testSettingsDecodeAllMissingNullAndFutureFieldsTolerantly() throws {
        let full = #"{"agent_approvals":false,"compression_prepare_ahead":true,"x_search_provider":"xai-oauth","max_tokens":null,"auto_title_timing":"after_reply","auto_title_refresh_every":"20","check_for_updates":true,"auto_apply_updates":false,"summarize_updates_automatically":true,"update_channel":"nightly","update_channels":["experimental","stable","nightly"],"agent_update_channel":"canary","agent_update_channels":["stable","canary","main"],"agent_channel_selectable":false,"ignore_agent_updates":false,"continue_interrupted_chats":true,"future":{}}"#
        let settings = try APIClient.responseDecoder().decode(SettingsResponse.self, from: Data(full.utf8))
        XCTAssertEqual(settings.agentApprovals, false)
        XCTAssertEqual(settings.compressionPrepareAhead, true)
        XCTAssertEqual(settings.xSearchProvider, .xaiOAuth)
        // TAL-3129: every known provider decodes, a value a newer server adds reads as the fallback, and a wrong JSON type fails.
        XCTAssertEqual(try APIClient.responseDecoder().decode(SettingsResponse.self, from: Data(#"{"x_search_provider":"auto"}"#.utf8)).xSearchProvider, .auto)
        XCTAssertEqual(try APIClient.responseDecoder().decode(SettingsResponse.self, from: Data(#"{"x_search_provider":"xai"}"#.utf8)).xSearchProvider, .xai)
        XCTAssertEqual(try APIClient.responseDecoder().decode(SettingsResponse.self, from: Data(#"{"x_search_provider":"future-oauth"}"#.utf8)).xSearchProvider, .other)
        XCTAssertThrowsError(try APIClient.responseDecoder().decode(SettingsResponse.self, from: Data(#"{"x_search_provider":1}"#.utf8)))
        XCTAssertEqual(settings.autoTitleTiming, .afterReply)
        // TAL-3130: a timing a newer server adds reads as the fallback, and a wrong JSON type fails the validated response.
        let future = try APIClient.responseDecoder().decode(SettingsResponse.self, from: Data(#"{"auto_title_timing":"on_idle"}"#.utf8))
        XCTAssertEqual(future.autoTitleTiming, .other)
        XCTAssertThrowsError(try APIClient.responseDecoder().decode(SettingsResponse.self, from: Data(#"{"auto_title_timing":1}"#.utf8)))
        XCTAssertEqual(settings.autoTitleRefreshEvery, "20")
        XCTAssertEqual(settings.checkForUpdates, true)
        XCTAssertEqual(settings.autoApplyUpdates, false)
        XCTAssertEqual(settings.summarizeUpdatesAutomatically, true)
        XCTAssertEqual(settings.updateChannel, "nightly")
        XCTAssertEqual(settings.updateChannels, ["experimental", "stable", "nightly"])
        XCTAssertEqual(settings.agentUpdateChannel, "canary")
        XCTAssertEqual(settings.agentUpdateChannels, ["stable", "canary", "main"])
        XCTAssertEqual(settings.agentChannelSelectable, false)
        // TAL-3126: selectable=true decodes cleanly, and wrong JSON types fail the validated response.
        XCTAssertEqual(try APIClient.responseDecoder().decode(SettingsResponse.self, from: Data(#"{"agent_channel_selectable":true}"#.utf8)).agentChannelSelectable, true)
        XCTAssertThrowsError(try APIClient.responseDecoder().decode(SettingsResponse.self, from: Data(#"{"agent_update_channels":42}"#.utf8)))
        XCTAssertThrowsError(try APIClient.responseDecoder().decode(SettingsResponse.self, from: Data(#"{"agent_channel_selectable":"true"}"#.utf8)))
        XCTAssertEqual(settings.ignoreAgentUpdates, false)
        XCTAssertEqual(settings.continueInterruptedChats, true)
        XCTAssertNil(settings.maxTokens)
        XCTAssertTrue(settings.hasMaxTokens)
        let allFields = try JSONDecoder().decode([String: JSONValue].self, from: Data(full.utf8))
        let nulls = String(decoding: try JSONEncoder().encode(allFields.mapValues { _ in JSONValue.null }), as: UTF8.self)
        for json in ["{}", nulls, #"{"agent_approvals":null,"compression_prepare_ahead":null,"update_channels":null,"max_tokens":null}"#,
                     #"{"agent_approvals":"true","compression_prepare_ahead":"false","update_channels":42,"max_tokens":{}}"#] {
            let absent = try APIClient.responseDecoder().decode(SettingsResponse.self, from: Data(json.utf8))
            XCTAssertNil(absent.agentApprovals)
            XCTAssertNil(absent.compressionPrepareAhead)
            XCTAssertNil(absent.xSearchProvider)
            XCTAssertNil(absent.updateChannels)
            XCTAssertNil(absent.agentUpdateChannels)
            XCTAssertNil(absent.agentChannelSelectable)
            XCTAssertNil(absent.maxTokens)
            XCTAssertEqual(absent.hasMaxTokens, json != "{}")
        }
    }
}
