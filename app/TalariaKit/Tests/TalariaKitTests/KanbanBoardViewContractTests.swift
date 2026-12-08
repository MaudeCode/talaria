import XCTest
@testable import TalariaKit

/// The Board screen shows what the server's Board views decide (TAL-2996): which boards can be archived and how
/// cards fall into profile lanes come from `contracts/fixtures/kanban-board-view.json`, the server's own output.
@MainActor
extension KanbanFeatureStateTests {
    func testArchiveIsOfferedOnlyForBoardsTheServerMarksRemovable() async throws {
        let (state, _) = try await loadedBoardViewState()

        let archivable = state.boards.map { board in
            KanbanBoardRowPresentation(
                board: board,
                selectedBoardSlug: state.selectedBoardSlug,
                sharedActiveBoardSlug: state.sharedActiveBoardSlug,
                canManageBoards: state.canManageBoards
            ).actions.contains(.archive)
        }
        XCTAssertEqual(state.boards.map(\.slug), ["default", "ops", "old"])
        XCTAssertEqual(archivable, [false, true, false], "An already archived board is not removable")
    }

    func testProfileLanesFollowTheServerLanes() async throws {
        let (state, client) = try await loadedBoardViewState()
        state.selectedStatus = "todo"

        let lanes = state.visibleLanes
        XCTAssertEqual(lanes.map(\.profile), ["builder", nil], "Server lane order; a lane without todo cards is left out")
        XCTAssertEqual(lanes.map(\.count), [2, 1], "Each header shows the server's lane total")
        XCTAssertEqual(lanes.map { $0.cards.map(\.cardID) }, [["t_1"], ["t_2"]])

        let move = Task { await state.moveCard(try XCTUnwrap(state.visibleCards.last), to: "ready") }
        await client.waitForHeldWrite()
        state.selectedStatus = "ready"
        XCTAssertEqual(
            state.visibleLanes.map { $0.cards.map(\.cardID) },
            [["t_4"], ["t_3"], ["t_2"]],
            "A moved card stays in its server lane while the write is pending"
        )
        await client.releaseHeldWrite()
        _ = await move.result
    }

    func testLaneSwitchSavesTheServerViewAndRollsBackARefusedWrite() async throws {
        let (state, client) = try await loadedBoardViewState()
        XCTAssertTrue(state.groupByProfile, "The switch shows the server's saved view")

        var draft = KanbanFiltersDraft(model: state)
        draft.groupsByProfile = false
        XCTAssertTrue(state.groupByProfile, "A cancelled draft saves nothing")

        await client.holdNextWrite()
        let turnOff = Task { await draft.apply(to: state) }
        await client.waitForHeldWrite()
        XCTAssertFalse(state.groupByProfile, "The switch changes before the server answers")
        await client.releaseHeldWrite()
        await turnOff.value
        XCTAssertFalse(state.groupByProfile)
        XCTAssertTrue(state.visibleLanes.isEmpty, "The reread carries no lanes once the view is off")
        XCTAssertFalse(state.laneViewSaveFailed)

        await client.refuseNextWrite()
        await state.setGroupByProfile(true)
        XCTAssertFalse(state.groupByProfile, "A refused write rolls the switch back")
        XCTAssertTrue(state.laneViewSaveFailed)
        let writes = await client.laneWrites
        XCTAssertEqual(writes, [false, true])
    }

    func testSearchAsksTheServerAndKeepsTheCardsUntilItAnswers() async throws {
        continueAfterFailure = false
        let (state, client) = try await loadedBoardViewState()
        state.selectedStatus = "todo"

        state.searchText = " t_1 "
        XCTAssertEqual(state.visibleCards.map(\.cardID), ["t_1", "t_2"], "Typing alone never filters on the device")

        await client.holdNextWrite()
        let search = Task { await state.applySearch() }
        await client.waitForHeldWrite()
        let request = await client.boardRequests.last
        XCTAssertEqual(request?.search, "t_1")
        XCTAssertEqual(state.visibleCards.map(\.cardID), ["t_1", "t_2"], "The cards stay until the server answers")
        await client.releaseHeldWrite()
        await search.value
        XCTAssertEqual(state.visibleCards.map(\.cardID), ["t_1"])
        XCTAssertEqual(state.statusCount("ready"), 0, "Counts follow the server's matches")

        // Typing cancels the read in flight; the next pause rereads even when the query normalizes to the same text.
        state.searchText = "t_2"
        await client.holdNextWrite()
        let cancelled = Task { await state.applySearch() }
        await client.waitForHeldWrite()
        cancelled.cancel()
        await client.releaseHeldWrite()
        await cancelled.value
        XCTAssertFalse(state.refreshFailed, "A cancelled read is not a failed refresh")
        state.searchText = "t_2 "
        await state.applySearch()
        XCTAssertEqual(state.visibleCards.map(\.cardID), ["t_2"])
    }

    private func loadedBoardViewState() async throws -> (KanbanFeatureState, BoardViewClient) {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("kanban-board-view")) as? [String: [String: Any]])
        let client = BoardViewClient(
            boards: try JSONSerialization.data(withJSONObject: XCTUnwrap(fixture["boards"]?["view"])),
            board: try JSONSerialization.data(withJSONObject: XCTUnwrap(fixture["laned_board"]?["view"]))
        )
        let state = KanbanFeatureState(server: URL(string: "https://example.test")!, defaults: defaults, client: client)
        await state.load()
        return (state, client)
    }
}

/// Serves the fixture's Board views; the saved lane view decides whether the Board view carries lanes, as on the server.
private actor BoardViewClient: KanbanDataClient {
    private let boards: Data
    private let board: Data
    private var laneByProfile = true
    private(set) var laneWrites: [Bool] = []
    private(set) var boardRequests: [KanbanBoardRequest] = []
    private var holdsWrite = false
    private var refusesWrite = false
    private var heldWrite: CheckedContinuation<Void, Never>?
    private var heldWriteArrived: CheckedContinuation<Void, Never>?

    init(boards: Data, board: Data) {
        self.boards = boards
        self.board = board
    }

    func kanbanConfiguration() -> KanbanConfiguration { KanbanFixtures.configuration }
    func kanbanBoards() throws -> KanbanBoardsResponse { try decode(boards) }
    func kanbanStats(board: String) -> KanbanStats { KanbanFixtures.stats }
    func kanbanAssignees(board: String) -> KanbanAssigneeHistory { KanbanFixtures.history }

    func kanbanBoard(_ request: KanbanBoardRequest) async throws -> KanbanBoardSnapshot {
        boardRequests.append(request)
        await holdIfAsked()
        // URLSession reports a cancelled request as a cancelled URL error.
        if Task.isCancelled { throw URLError(.cancelled) }
        var view = try XCTUnwrap(JSONSerialization.jsonObject(with: board) as? [String: Any])
        view["lane_by_profile"] = laneByProfile
        if !laneByProfile { view["lanes"] = nil }
        if let search = request.search {
            // The server's own matching is pinned by its TAL-567 test; this stand-in matches card ids only.
            let columns = try XCTUnwrap(view["columns"] as? [[String: Any]])
            view["columns"] = columns.map { column in
                var column = column
                column["tasks"] = (column["tasks"] as? [[String: Any]] ?? []).filter { ($0["id"] as? String) == search }
                return column
            }
        }
        return try decode(JSONSerialization.data(withJSONObject: view))
    }

    func updateKanbanConfiguration(laneByProfile: Bool) async throws -> KanbanConfiguration {
        laneWrites.append(laneByProfile)
        await holdIfAsked()
        if refusesWrite {
            refusesWrite = false
            throw APIError.http(statusCode: 403, body: nil)
        }
        self.laneByProfile = laneByProfile
        return KanbanFixtures.configuration
    }

    func setKanbanCardStatus(_ request: KanbanCardStatusRequest) async throws -> KanbanCardMutationEnvelope {
        holdsWrite = true
        await holdIfAsked()
        throw APIError.http(statusCode: 409, body: nil)
    }

    func holdNextWrite() { holdsWrite = true }
    func refuseNextWrite() { refusesWrite = true }

    func waitForHeldWrite() async {
        if heldWrite != nil { return }
        await withCheckedContinuation { heldWriteArrived = $0 }
    }

    func releaseHeldWrite() {
        heldWrite?.resume()
        heldWrite = nil
    }

    private func holdIfAsked() async {
        guard holdsWrite else { return }
        holdsWrite = false
        await withCheckedContinuation { continuation in
            heldWrite = continuation
            heldWriteArrived?.resume()
            heldWriteArrived = nil
        }
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(T.self, from: data)
    }
}
