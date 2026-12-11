import XCTest
import SwiftData
@testable import TalariaKit

/// TAL-3122: a server with per-source sidebar display (TAL-3120) decides which outside chats the list holds and how it
/// groups them; an older server's rows still go through the App's own switches.
@MainActor
extension SessionListMutationTests {
    /// A server-driven list: a Talaria chat, and two Cowtail chats the server files under its collapsible group.
    private static let serverDrivenList = """
    {"sessions":[
      {"session_id":"talaria","title":"Talaria chat","source_display_id":null,"sidebar_group":"recent"},
      {"session_id":"cowtail-1","title":"Cowtail 1","source_kind":"other","is_cli_session":false,
       "source_display_id":"source:cowtail","visibility_setting":null,"sidebar_group":"source:cowtail"},
      {"session_id":"cowtail-2","title":"Cowtail 2","source_kind":"other","is_cli_session":false,
       "source_display_id":"source:cowtail","visibility_setting":null,"sidebar_group":"source:cowtail"}
    ],"sidebar_groups":[
      {"kind":"recent","title":"Recents"},
      {"kind":"source:cowtail","title":"Cowtail","collapsible":true,"count":2,"truncated":false,"source_id":"source:cowtail"}
    ]}
    """

    private static let switchesOff = AutomatedSessionVisibility(showsCron: false, showsCli: false, showsWebhook: false)

    func testServerDrivenListAsksWithoutSwitchesAndKeepsTheSourcesTheServerLists() async throws {
        let requests = LockedTestValue<[URL]>([])
        let viewModel = try makeViewModel { request in
            requests.value.append(try XCTUnwrap(request.url))
            return apiTestJSONResponse(Self.serverDrivenList, for: request)
        }

        await viewModel.load()

        let query = try XCTUnwrap(requests.value.last.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) })
        XCTAssertEqual(query.path, "/api/sessions")
        XCTAssertFalse(query.queryItems?.contains { $0.name.hasPrefix("show_") } ?? false,
                       "The server's own source settings decide, so the App sends none of its switches")
        XCTAssertEqual(
            viewModel.visibleSessions(searchText: "", selectedProjectID: nil, automatedVisibility: Self.switchesOff)
                .compactMap(\.sessionId),
            ["talaria", "cowtail-1", "cowtail-2"],
            "The App's own switches no longer hide rows the server chose to list"
        )
    }

    func testServerDrivenGroupsBecomeCollapsibleSectionsOutsideRecents() async throws {
        let requests = LockedTestValue(0)
        let viewModel = try makeViewModel { request in
            requests.value += 1
            return apiTestJSONResponse(Self.serverDrivenList, for: request)
        }
        await viewModel.load()
        await viewModel.load()

        XCTAssertEqual(requests.value, 3, "Only the first list, asked the older way, is asked again")
        let sections = viewModel.sidebarSections(searchText: "", selectedProjectID: nil, automatedVisibility: Self.switchesOff)
        XCTAssertEqual(sections.ordinary.compactMap(\.sessionId), ["talaria"])
        XCTAssertEqual(sections.groups.map(\.kind), ["source:cowtail"])
        let cowtail = sections["source:cowtail"]
        XCTAssertEqual(cowtail.title, "Cowtail")
        XCTAssertEqual(cowtail.sessions.compactMap(\.sessionId), ["cowtail-1", "cowtail-2"])
        XCTAssertEqual(cowtail.totalCount, 2)
        XCTAssertTrue(cowtail.showsDisclosure(isSearchActive: false))
    }

    func testASourceDisplayChoiceShowsAtOnceAndRollsBackWhenTheServerKeepsItsMode() async throws {
        let viewModel = try makeViewModel { request in apiTestJSONResponse(Self.serverDrivenList, for: request) }
        await viewModel.load()
        func sections() -> SessionSidebarSections {
            viewModel.sidebarSections(searchText: "", selectedProjectID: nil, automatedVisibility: Self.switchesOff)
        }

        viewModel.applySourceDisplayChange(.init(sourceID: "source:cowtail", mode: .inline, title: "Cowtail", settled: false))
        XCTAssertEqual(sections().ordinary.compactMap(\.sessionId), ["talaria", "cowtail-1", "cowtail-2"])
        XCTAssertEqual(sections().groups, [], "In Recents, the source's rows leave their group at once")

        viewModel.applySourceDisplayChange(.init(sourceID: "source:cowtail", mode: .hidden, title: "Cowtail", settled: false))
        XCTAssertEqual(sections().ordinary.compactMap(\.sessionId), ["talaria"])
        XCTAssertEqual(sections().groups, [])

        // In Recents again before the earlier writes finish: an earlier write settling, even one with this mode,
        // leaves the latest choice showing until its own write settles.
        let latest = SidebarSourceDisplayChange(sourceID: "source:cowtail", mode: .inline, title: "Cowtail", settled: false)
        viewModel.applySourceDisplayChange(latest)
        for earlier in [SidebarSourceDisplayMode.inline, .hidden] {
            XCTAssertFalse(viewModel.applySourceDisplayChange(
                .init(sourceID: "source:cowtail", mode: earlier, title: "Cowtail", settled: true)
            ))
            XCTAssertEqual(sections().ordinary.compactMap(\.sessionId), ["talaria", "cowtail-1", "cowtail-2"])
        }

        // Its write settled and the server's list still groups the source: the refused choice rolls back.
        XCTAssertTrue(viewModel.applySourceDisplayChange(
            .init(sourceID: "source:cowtail", mode: .inline, title: "Cowtail", settled: true, writeID: latest.writeID)
        ))
        XCTAssertEqual(sections().ordinary.compactMap(\.sessionId), ["talaria", "cowtail-1", "cowtail-2"],
                       "Until the server's next list answers")
        await viewModel.load()
        XCTAssertEqual(sections().ordinary.compactMap(\.sessionId), ["talaria"])
        XCTAssertEqual(sections()["source:cowtail"].sessions.compactMap(\.sessionId), ["cowtail-1", "cowtail-2"])
    }

    func testGroupingASourceFilesItsRowsUnderANewGroupBeforeTheServerListsIt() async throws {
        let viewModel = try makeViewModel { request in
            apiTestJSONResponse("""
            {"sessions":[
              {"session_id":"talaria","title":"Talaria chat","source_display_id":null,"sidebar_group":"recent"},
              {"session_id":"terminal","title":"Terminal","source_kind":"cli","source_display_id":"cli","sidebar_group":"recent"}
            ],"sidebar_groups":[{"kind":"recent","title":"Recents"}]}
            """, for: request)
        }
        await viewModel.load()

        viewModel.applySourceDisplayChange(.init(sourceID: "cli", mode: .grouped, title: "Terminal and desktop apps", settled: false))

        let sections = viewModel.sidebarSections(searchText: "", selectedProjectID: nil, automatedVisibility: Self.switchesOff)
        XCTAssertEqual(sections.ordinary.compactMap(\.sessionId), ["talaria"])
        XCTAssertEqual(sections["cli"].title, "Terminal and desktop apps")
        XCTAssertEqual(sections["cli"].sessions.compactMap(\.sessionId), ["terminal"])
        XCTAssertEqual(sections["cli"].totalCount, 1)
    }

    func testAnOfflineRelaunchShowsTheServersGroupsFromTheCache() async throws {
        let server = try XCTUnwrap(URL(string: "https://example.test"))
        let cache = makeResponseCache(server: server)
        let context = try makeContext()
        let client = try makeClient(server: server) { request in apiTestJSONResponse(Self.serverDrivenList, for: request) }
        await SessionListViewModel(server: server, client: client, responseCache: cache).load(modelContext: context)

        let offline = try makeClient(server: server) { _ in throw URLError(.notConnectedToInternet) }
        let relaunch = SessionListViewModel(server: server, client: offline, responseCache: cache)
        relaunch.paintCachedStateIfEmpty(modelContext: context)
        await relaunch.load(modelContext: context)

        XCTAssertTrue(relaunch.isViewingCachedData)
        let sections = relaunch.sidebarSections(searchText: "", selectedProjectID: nil, automatedVisibility: Self.switchesOff)
        XCTAssertEqual(sections.ordinary.compactMap(\.sessionId), ["talaria"])
        XCTAssertEqual(sections["source:cowtail"].sessions.compactMap(\.sessionId), ["cowtail-1", "cowtail-2"])
        XCTAssertEqual(sections["source:cowtail"].totalCount, 2)
    }

    /// An older server lists API and plugin chats under the CLI switch without `is_cli_session`, and names the switch
    /// in `visibility_setting`: the App's switches hide them too.
    func testOlderServerRowsFollowTheSwitchTheyBelongTo() throws {
        let decoder = APIClient.responseDecoder()
        func row(_ json: String) throws -> SessionSummary { try decoder.decode(SessionSummary.self, from: Data(json.utf8)) }
        let cowtail = try row(#"{"session_id":"cowtail","source_kind":"other","is_cli_session":false}"#)
        let api = try row(#"{"session_id":"api","source_kind":"api","is_cli_session":false}"#)
        let cron = try row(#"{"session_id":"job","visibility_setting":"show_cron_sessions"}"#)
        let cliOff = AutomatedSessionVisibility(showsCron: true, showsCli: false)

        XCTAssertFalse(cliOff.shows(cowtail))
        XCTAssertFalse(cliOff.shows(api))
        XCTAssertTrue(cliOff.shows(cron))
        XCTAssertFalse(AutomatedSessionVisibility(showsCron: false, showsCli: true).shows(cron))
        XCTAssertTrue(AutomatedSessionVisibility(showsCron: true, showsCli: true).shows(cowtail))
    }
}
