import XCTest
@testable import TalariaKit

// TAL-437: a chat's composer shows the last profile, model, workspace and command choices
// before its configuration loads.
@MainActor
extension ChatViewModelSendTests {
    func testComposerShowsTheLastCatalogsBeforeTheyLoad() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        let cache = ResponseCache(server: try XCTUnwrap(URL(string: "https://example.test")), root: root)
        let routes: TestRoutes = [
            "/api/profiles": .json(#"{"active": "work", "profiles": [{"name": "work"}]}"#),
            "/api/models": .reply { request in
                return apiTestJSONResponse(
                    #"{"groups": [{"name": "OpenAI", "provider_id": "openai", "models": [{"id": "gpt-5", "name": "GPT-5"}]}]}"#,
                    for: request
                )
            },
            "/api/reasoning": .json(#"{"reasoning_effort": "medium"}"#),
            "/api/workspaces": .json(#"{"workspaces": [{"path": "/repo", "name": "Repo"}]}"#),
            "/api/commands": .json(#"{"commands": [{"name": "compress", "description": "Compress"}]}"#),
        ]
        let firstChat = try makeViewModel(
            sessionSummary: makeSession(model: "gpt-5", modelProvider: "openai", profile: "work"),
            responseCache: cache,
            handler: routes.handle
        )
        await firstChat.loadComposerConfiguration()

        let nextChat = try makeViewModel(
            sessionSummary: makeSession(model: "gpt-5", modelProvider: "openai", profile: "work"),
            responseCache: cache
        ) { request in
            XCTFail("Seeding must not request \(request.url?.path ?? "nil")")
            throw URLError(.badURL)
        }
        nextChat.showCachedComposerChoices()

        XCTAssertEqual(nextChat.profileOptions.compactMap(\.name), ["work"])
        XCTAssertEqual(nextChat.selectedProfileName, "work")
        XCTAssertEqual(nextChat.modelCatalogGroups.flatMap(\.models).compactMap(\.id), ["gpt-5"])
        XCTAssertEqual(nextChat.workspaceRoots.compactMap(\.name), ["Repo"])
        XCTAssertEqual(nextChat.agentCommands.compactMap(\.name), ["compress"])
    }

    func testASendBeforeTheLiveLoadNeverTargetsTheCachedProfile() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        let cache = ResponseCache(server: try XCTUnwrap(URL(string: "https://example.test")), root: root)
        // Another device may have switched away from "work" since this was saved.
        cache.entry(ResponseCache.Kind.profiles).save(Data(#"{"active": "work", "profiles": [{"name": "work"}]}"#.utf8))
        let streamClient = SpySSEStreamingClient()
        let routes: TestRoutes = [
            "/api/chat/start": .reply { request in
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertNil(body["profile"], "Only a live or user-picked profile is sent")
                return apiTestJSONResponse(#"{"session_id": "session-abc", "stream_id": "stream-1"}"#, for: request)
            },
        ]
        let viewModel = try makeViewModel(
            streamClient: streamClient,
            sessionSummary: makeSession(profile: nil),
            responseCache: cache,
            handler: routes.handle
        )
        viewModel.showCachedComposerChoices()
        XCTAssertEqual(viewModel.selectedProfileName, "work", "The cached profile still shows")

        let didStart = await viewModel.sendMessage("Hello")

        XCTAssertTrue(didStart)
    }
}
