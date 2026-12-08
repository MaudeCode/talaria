import XCTest
import AVFoundation
import ImageIO
import SwiftData
import UniformTypeIdentifiers
@testable import TalariaKit

@MainActor
extension ChatViewModelSendTests {
    func testCancelledWorkspaceSuggestionsLeaveComposerErrorClear() async throws {
        let host = "workspace-suggestions-cancellation.test"
        let requested = expectation(description: "Workspace suggestions request started")
        let requests = DeferredRequests()
        DeferredMockURLProtocol.setOnRequest({ transport in
            XCTAssertEqual(transport.request.url?.path, "/api/workspaces/suggest")
            _ = requests.append(transport)
            requested.fulfill()
        }, forHost: host)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }
        let model = try makeViewModel(server: URL(string: "https://\(host)")!, protocolClasses: [DeferredMockURLProtocol.self]) { _ in
            throw URLError(.badURL)
        }

        let load = Task { await model.loadWorkspaceSuggestions(prefix: "/fixture") }
        await fulfillment(of: [requested], timeout: 10)
        load.cancel()
        await load.value
        guard requests.count == 1 else { return XCTFail("Expected one in-flight suggestions request") }
        await requests.request(at: 0).waitUntilStopped("Cancelling the suggestions load must cancel its request")

        XCTAssertNil(model.composerConfigurationErrorMessage)
    }

    func testRefusedWorkspaceSlashCommandSetsOneDismissibleError() async throws {
        let body = #"{"error":"Workspace does not exist."}"#
        let model = try makeViewModel { request in
            guard request.url?.path == "/api/session/update" else { throw URLError(.badURL) }
            XCTAssertEqual(try apiTestJSONBody(from: request)["workspace"] as? String, "/missing")
            return apiTestJSONResponse(body, statusCode: 400, for: request)
        }

        let result = await SlashCommandExecutor.execute(text: "/workspace /missing", viewModel: model)

        guard case .unsupported(let message) = result else {
            return XCTFail("Expected a workspace refusal, got \(result)")
        }
        XCTAssertEqual(message, APIError.http(statusCode: 400, body: body).localizedDescription)
        model.setSendErrorMessage(message)
        XCTAssertEqual(model.sendErrorMessage, message)
        XCTAssertNil(model.composerConfigurationErrorMessage, "The slash refusal already appears as the send error")

        model.clearComposerErrors()

        XCTAssertNil(model.sendErrorMessage)
        XCTAssertNil(model.composerConfigurationErrorMessage)
    }

    func testComposerConfigurationHidesTransportFailure() async throws {
        let model = try makeViewModel { request in
            switch request.url?.path {
            case "/api/profiles": throw URLError(.networkConnectionLost)
            case "/api/commands": return apiTestJSONResponse(#"{"commands":[]}"#, for: request)
            default: return apiTestJSONResponse("{}", statusCode: 404, for: request)
            }
        }

        await model.loadComposerConfiguration()

        XCTAssertNil(model.composerConfigurationErrorMessage, "The composer must not show a connection error")
    }

    func testComposerConfigurationShowsServerFailure() async throws {
        let body = #"{"error":"Profile settings could not load"}"#
        let model = try makeViewModel { request in
            switch request.url?.path {
            case "/api/profiles": return apiTestJSONResponse(body, statusCode: 500, for: request)
            case "/api/commands": return apiTestJSONResponse(#"{"commands":[]}"#, for: request)
            default: return apiTestJSONResponse("{}", statusCode: 404, for: request)
            }
        }

        await model.loadComposerConfiguration()

        XCTAssertEqual(model.composerConfigurationErrorMessage, APIError.http(statusCode: 500, body: body).localizedDescription)
    }

    func testChatStartWaitsForToolsetsWhileTheMessageAppearsImmediately() async throws {
        for status in [200, 403, 500] {
            let host = "toolsets-send-\(status).test"
            let heldWrites = DeferredRequests()
            let starts = DeferredRequests()
            let writeAnswered = LockedTestValue(false)
            let startsBeforeAnswer = LockedCounter()
            DeferredMockURLProtocol.setOnRequest({ request in
                switch request.request.url?.path {
                case "/api/session":
                    request.complete(withJSON: #"{"session":{"session_id":"session-abc","messages":[],"enabled_toolsets":["web"]}}"#)
                case "/api/session/toolsets":
                    _ = heldWrites.append(request)
                case "/api/chat/start":
                    if !writeAnswered.value { _ = startsBeforeAnswer.increment() }
                    _ = starts.append(request)
                    request.complete(withJSON: #"{"session_id":"session-abc","stream_id":"stream-toolsets"}"#)
                default:
                    request.complete(withJSON: "{}")
                }
            }, forHost: host)
            defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }
            let model = try makeViewModel(streamClient: SpySSEStreamingClient(),
                server: try XCTUnwrap(URL(string: "https://\(host)")), protocolClasses: [DeferredMockURLProtocol.self],
                handler: { _ in throw URLError(.badURL) })
            defer { model.cleanupPollingTasks() }
            await model.loadMessages()
            let save = Task { await model.saveSessionToolsets(["file"]) }
            try await waitUntil { heldWrites.count == 1 }
            let send = Task { await model.sendMessage("Use the chosen tools") }
            try await waitUntil { model.messages.contains { $0.content == "Use the chosen tools" } }
            writeAnswered.value = true
            heldWrites.request(at: 0).complete(withJSON: status == 200
                ? #"{"ok":true,"enabled_toolsets":["file"]}"# : #"{"error":"toolset save failed"}"#, statusCode: status)
            let saved = await save.value
            let sent = await send.value
            XCTAssertEqual(saved, status == 200)
            XCTAssertEqual(sent, status == 200, "A rejected configuration aborts the dependent send")
            XCTAssertEqual(starts.count, status == 200 ? 1 : 0)
            // The transport stays free to start requests while only the toolset response is held.
            XCTAssertEqual(startsBeforeAnswer.count, 0, "Chat must not start against the previous persisted toolsets")
        }
    }


    func testComposerConfigurationUsesSessionProfileDefaultBeforeSending() async throws {
        let openRouterModel = "deepseek/deepseek-chat-v3-0324:free"
        let streamClient = SpySSEStreamingClient()
        let requestPaths = LockedTestValue<[String]>([])
        let viewModel = try makeViewModel(
            streamClient: streamClient,
            sessionSummary: makeSession(model: nil, modelProvider: nil, profile: "work")
        ) { request in
            requestPaths.value.append(request.url?.path ?? "")

            switch request.url?.path {
            case "/api/profiles":
                return apiTestJSONResponse("""
                {
                  "active": "default",
                  "profiles": [
                    {"name": "default", "model": "gpt-5.4", "provider": "openai", "is_default": true},
                    {"name": "work", "model": "\(openRouterModel)", "provider": "openrouter"}
                  ]
                }
                """, for: request)
            case "/api/profile/switch":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["name"] as? String, "work")
                return apiTestJSONResponse("""
                {
                  "active": "work",
                  "default_model": "\(openRouterModel)",
                  "default_workspace": "/tmp/workspace",
                  "profiles": [
                    {"name": "default", "model": "gpt-5.4", "provider": "openai", "is_default": true},
                    {"name": "work", "model": "\(openRouterModel)", "provider": "openrouter", "is_active": true}
                  ]
                }
                """, for: request)
            case "/api/models":
                return apiTestJSONResponse("""
                {
                  "default_model": "\(openRouterModel)",
                  "active_provider": "openrouter",
                  "groups": [
                    {
                      "name": "OpenRouter",
                      "provider_id": "openrouter",
                      "models": [
                        {"id": "\(openRouterModel)", "name": "DeepSeek Chat v3 Free"}
                      ]
                    }
                  ]
                }
                """, for: request)
            case "/api/reasoning":
                return apiTestJSONResponse(#"{"reasoning_effort": "medium"}"#, for: request)
            case "/api/workspaces":
                return apiTestJSONResponse(#"{"workspaces": [{"path": "/tmp/workspace"}], "last": "/tmp/workspace"}"#, for: request)
            case "/api/commands":
                return apiTestJSONResponse(#"{"commands": []}"#, for: request)
            case "/api/chat/start":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["session_id"] as? String, "session-abc")
                XCTAssertEqual(body["model"] as? String, openRouterModel)
                XCTAssertEqual(body["model_provider"] as? String, "openrouter")
                XCTAssertEqual(body["profile"] as? String, "work")
                XCTAssertNil(body["explicit_model_pick"])
                return apiTestJSONResponse(#"{"session_id": "session-abc", "stream_id": "stream-profile"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.loadComposerConfiguration()
        XCTAssertEqual(viewModel.selectedModelID, openRouterModel)
        XCTAssertEqual(viewModel.selectedProfileTitle, "work")

        let didStart = await viewModel.sendMessage("Use the profile default")

        XCTAssertTrue(didStart)
        XCTAssertEqual(streamClient.startedURLs.count, 1)
        // The configuration's own request order is `ChatComposerConfigLoaderTests`' (TAL-839).
        XCTAssertEqual(requestPaths.value.prefix(2), ["/api/profiles", "/api/profile/switch"])
        XCTAssertEqual(requestPaths.value.dropFirst(2).dropLast().sorted(),
                       ["/api/commands", "/api/models", "/api/reasoning", "/api/workspaces"])
        XCTAssertEqual(requestPaths.value.last, "/api/chat/start")
    }

    @MainActor
    func testSessionModelOverrideSurvivesProfileDefaultLoad() async throws {
        let openRouterDefault = "deepseek/deepseek-chat-v3-0324:free"
        let sessionModel = "@openai:gpt-5.5"
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(
            streamClient: streamClient,
            sessionSummary: makeSession(model: sessionModel, modelProvider: "openai", profile: "work")
        ) { request in
            switch request.url?.path {
            case "/api/profiles":
                return apiTestJSONResponse("""
                {
                  "active": "work",
                  "profiles": [
                    {"name": "work", "model": "\(openRouterDefault)", "provider": "openrouter", "is_active": true}
                  ]
                }
                """, for: request)
            case "/api/models":
                return apiTestJSONResponse("""
                {
                  "default_model": "\(openRouterDefault)",
                  "active_provider": "openrouter",
                  "groups": [
                    {
                      "name": "OpenRouter",
                      "provider_id": "openrouter",
                      "models": [
                        {"id": "\(openRouterDefault)", "name": "DeepSeek Chat v3 Free"}
                      ]
                    },
                    {
                      "name": "OpenAI",
                      "provider_id": "openai",
                      "models": [
                        {"id": "\(sessionModel)", "name": "GPT 5.5"}
                      ]
                    }
                  ]
                }
                """, for: request)
            case "/api/reasoning":
                return apiTestJSONResponse(#"{"reasoning_effort": "medium"}"#, for: request)
            case "/api/workspaces":
                return apiTestJSONResponse(#"{"workspaces": [{"path": "/tmp/workspace"}], "last": "/tmp/workspace"}"#, for: request)
            case "/api/commands":
                return apiTestJSONResponse(#"{"commands": []}"#, for: request)
            case "/api/chat/start":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["model"] as? String, sessionModel)
                XCTAssertEqual(body["model_provider"] as? String, "openai")
                XCTAssertEqual(body["profile"] as? String, "work")
                XCTAssertNil(body["explicit_model_pick"])
                return apiTestJSONResponse(#"{"session_id": "session-abc", "stream_id": "stream-override"}"#, for: request)
            case "/api/default-model":
                XCTFail("Session-scoped chat model overrides must not save profile defaults.")
                throw URLError(.badURL)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.loadComposerConfiguration()
        XCTAssertEqual(viewModel.selectedModelID, sessionModel)

        let didStart = await viewModel.sendMessage("Keep the session override")

        XCTAssertTrue(didStart)
        XCTAssertEqual(streamClient.startedURLs.count, 1)
    }

    @MainActor
    private func runConcurrentWorkspaceSelectionDuringConfigurationLoad(
        initialWorkspace: String = "/tmp/workspace",
        selectedWorkspace: String = "/tmp/selected-workspace",
        workspaceUpdateStatusCode: Int = 200,
        workspaceUpdateJSON: String
    ) async throws -> (viewModel: ChatViewModel, didSelectWorkspace: Bool, profileRequestCount: Int) {
        let host = "composer-config-concurrent-workspace-\(UUID().uuidString.lowercased()).test"
        let heldFirstProfiles = DeferredRequests()
        let heldWorkspaceUpdates = DeferredRequests()
        let profileRequests = LockedCounter()
        let profilesJSON = """
        {
          "active": "work",
          "profiles": [
            {"name": "work", "model": "gpt-5.4", "provider": "openai", "is_active": true}
          ]
        }
        """

        DeferredMockURLProtocol.setOnRequest({ transport in
            switch transport.request.url?.path {
            case "/api/profiles":
                if profileRequests.increment() == 1 {
                    _ = heldFirstProfiles.append(transport)
                } else {
                    transport.complete(withJSON: profilesJSON)
                }
            case "/api/session/update":
                do {
                    let body = try apiTestJSONBody(from: transport.request)
                    XCTAssertEqual(body["session_id"] as? String, "session-abc")
                    XCTAssertEqual(body["workspace"] as? String, selectedWorkspace)
                    XCTAssertEqual(body["model"] as? String, "gpt-5.4")
                    XCTAssertEqual(body["model_provider"] as? String, "openai")
                } catch {
                    XCTFail("Failed to decode /api/session/update body: \(error)")
                }
                _ = heldWorkspaceUpdates.append(transport)
            case "/api/models":
                transport.complete(withJSON: """
                {
                  "default_model": "gpt-5.4",
                  "active_provider": "openai",
                  "groups": [
                    {
                      "name": "OpenAI",
                      "provider_id": "openai",
                      "models": [
                        {"id": "gpt-5.4", "name": "GPT 5.4"}
                      ]
                    }
                  ]
                }
                """)
            case "/api/reasoning":
                transport.complete(withJSON: #"{"reasoning_effort": "medium"}"#)
            case "/api/workspaces":
                transport.complete(withJSON: """
                {
                  "workspaces": [
                    {"path": "\(initialWorkspace)"},
                    {"path": "\(selectedWorkspace)"}
                  ],
                  "last": "\(initialWorkspace)"
                }
                """)
            case "/api/commands":
                transport.complete(withJSON: #"{"commands": []}"#)
            default:
                XCTFail("Unexpected request path: \(transport.request.url?.path ?? "nil")")
                transport.fail(with: URLError(.badURL))
            }
        }, forHost: host)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }

        let viewModel = try makeViewModel(
            sessionSummary: makeSession(model: "gpt-5.4", modelProvider: "openai", profile: "work"),
            server: try XCTUnwrap(URL(string: "https://\(host)")),
            protocolClasses: [DeferredMockURLProtocol.self]
        ) { _ in
            XCTFail("The deferred transport answers every request")
            throw URLError(.badURL)
        }
        defer { viewModel.cleanupPollingTasks() }

        let loadTask = Task { @MainActor in
            await viewModel.loadComposerConfiguration()
        }
        defer { loadTask.cancel() }
        try await waitUntil { heldFirstProfiles.count == 1 }
        guard heldFirstProfiles.count == 1 else { return (viewModel, false, profileRequests.count) }

        let selectWorkspaceTask = Task { @MainActor in
            await viewModel.selectWorkspacePath(selectedWorkspace)
        }
        defer { selectWorkspaceTask.cancel() }
        try await waitUntil { heldWorkspaceUpdates.count == 1 }
        guard heldWorkspaceUpdates.count == 1 else { return (viewModel, false, profileRequests.count) }
        XCTAssertEqual(viewModel.selectedWorkspacePath, selectedWorkspace)
        XCTAssertTrue(viewModel.isUpdatingComposerConfiguration)

        heldFirstProfiles.request(at: 0).complete(withJSON: profilesJSON)
        await loadTask.value

        XCTAssertEqual(profileRequests.count, 1)
        XCTAssertTrue(viewModel.profileOptions.isEmpty, "The load that finished during the write must not apply")
        XCTAssertTrue(viewModel.modelCatalogGroups.isEmpty, "The load that finished during the write must not apply")
        XCTAssertEqual(viewModel.selectedWorkspacePath, selectedWorkspace)

        heldWorkspaceUpdates.request(at: 0).complete(withJSON: workspaceUpdateJSON, statusCode: workspaceUpdateStatusCode)
        let didSelectWorkspace = await selectWorkspaceTask.value

        try await waitUntil {
            profileRequests.count >= 2
                && !viewModel.isLoadingComposerConfiguration
                && !viewModel.profileOptions.isEmpty
                && !viewModel.modelCatalogGroups.isEmpty
        }

        return (viewModel, didSelectWorkspace, profileRequests.count)
    }

    @MainActor
    func testComposerConfigurationReloadDoesNotOverwriteConcurrentWorkspaceSelection() async throws {
        let selectedWorkspace = "/tmp/selected-workspace"
        let result = try await runConcurrentWorkspaceSelectionDuringConfigurationLoad(
            selectedWorkspace: selectedWorkspace,
            workspaceUpdateJSON: """
            {
              "session": {
                "session_id": "session-abc",
                "workspace": "\(selectedWorkspace)",
                "model": "gpt-5.4",
                "model_provider": "openai",
                "profile": "work"
              }
            }
            """
        )

        XCTAssertTrue(result.didSelectWorkspace)
        XCTAssertEqual(result.viewModel.selectedWorkspacePath, selectedWorkspace)
        XCTAssertEqual(result.viewModel.selectedModelID, "gpt-5.4")
        XCTAssertEqual(result.viewModel.selectedModelProviderID, "openai")
        XCTAssertEqual(result.viewModel.profileOptions.map(\.name), ["work"])
        XCTAssertEqual(result.viewModel.modelCatalogGroups.flatMap(\.models).map(\.id), ["gpt-5.4"])
        XCTAssertEqual(result.profileRequestCount, 2)
        XCTAssertNil(result.viewModel.composerConfigurationErrorMessage)
    }

    @MainActor
    func testDeferredComposerConfigurationReloadPreservesFailedWorkspaceWriteError() async throws {
        let body = #"{"error":"Workspace does not exist."}"#
        let expectedError = APIError.http(statusCode: 400, body: body).localizedDescription
        let result = try await runConcurrentWorkspaceSelectionDuringConfigurationLoad(
            workspaceUpdateStatusCode: 400,
            workspaceUpdateJSON: body
        )

        XCTAssertFalse(result.didSelectWorkspace)
        XCTAssertEqual(result.viewModel.selectedWorkspacePath, "/tmp/workspace")
        XCTAssertEqual(result.viewModel.profileOptions.map(\.name), ["work"])
        XCTAssertEqual(result.viewModel.modelCatalogGroups.flatMap(\.models).map(\.id), ["gpt-5.4"])
        XCTAssertEqual(result.profileRequestCount, 2)
        XCTAssertEqual(result.viewModel.composerConfigurationErrorMessage, expectedError)
        XCTAssertEqual(result.viewModel.lastError?.localizedDescription, expectedError)
    }

    @MainActor
    func testDraftSettingsRestoreDoesNotOverwriteANewerComposerInteraction() async throws {
        var requestCount = 0
        let viewModel = try makeViewModel(
            sessionSummary: makeSession(model: "gpt-5.4", modelProvider: "openai", profile: "work")
        ) { request in
            requestCount += 1
            XCTFail("A fenced restore must not call \(request.url?.path ?? "nil").")
            throw URLError(.badURL)
        }
        let expectedGeneration = viewModel.composerConfigurationInteractionGeneration
        viewModel.markComposerConfigurationInteraction()

        await viewModel.restoreDraftSettings(
            ChatDraftSettings(
                modelID: "claude-sonnet-4",
                modelProviderID: "anthropic",
                workspacePath: "/tmp/saved"
            ),
            expectedInteractionGeneration: expectedGeneration
        )

        XCTAssertEqual(viewModel.selectedModelID, "gpt-5.4")
        XCTAssertEqual(viewModel.selectedModelProviderID, "openai")
        XCTAssertEqual(viewModel.selectedWorkspacePath, "/tmp/workspace")
        XCTAssertEqual(requestCount, 0)
    }

    @MainActor
    func testDraftSettingsRestoreStopsWhenSavedProfileSwitchFails() async throws {
        var requestPaths: [String] = []
        let viewModel = try makeViewModel(
            sessionSummary: makeSession(model: "gpt-5.4", modelProvider: "openai", profile: "work")
        ) { request in
            let path = request.url?.path ?? ""
            requestPaths.append(path)
            switch path {
            case "/api/profiles":
                return apiTestJSONResponse("""
                {
                  "active": "work",
                  "profiles": [
                    {"name": "work", "model": "gpt-5.4", "provider": "openai", "is_active": true},
                    {"name": "saved", "model": "claude-sonnet-4", "provider": "anthropic"}
                  ]
                }
                """, for: request)
            case "/api/models":
                return apiTestJSONResponse("""
                {
                  "groups": [
                    {
                      "name": "Anthropic",
                      "provider_id": "anthropic",
                      "models": [{"id": "claude-sonnet-4", "name": "Claude Sonnet 4"}]
                    }
                  ]
                }
                """, for: request)
            case "/api/reasoning":
                return apiTestJSONResponse(#"{"reasoning_effort":"medium","effort_options":["medium","high"]}"#, for: request)
            case "/api/workspaces":
                return apiTestJSONResponse(#"{"workspaces":[{"path":"/tmp/workspace"},{"path":"/tmp/saved"}]}"#, for: request)
            case "/api/commands":
                return apiTestJSONResponse(#"{"commands":[]}"#, for: request)
            case "/api/profile/switch":
                let response = HTTPURLResponse(
                    url: try XCTUnwrap(request.url),
                    statusCode: 500,
                    httpVersion: nil,
                    headerFields: ["Content-Type": "application/json"]
                )!
                return (response, Data(#"{"error":"profile unavailable"}"#.utf8))
            case "/api/session/update":
                XCTFail("Dependent model or workspace settings must not apply after profile failure.")
                throw URLError(.badURL)
            default:
                XCTFail("Unexpected request path: \(path)")
                throw URLError(.badURL)
            }
        }

        await viewModel.loadComposerConfiguration()
        let expectedGeneration = viewModel.composerConfigurationInteractionGeneration
        await viewModel.restoreDraftSettings(
            ChatDraftSettings(
                modelID: "claude-sonnet-4",
                modelProviderID: "anthropic",
                reasoningEffort: "high",
                profileName: "saved",
                workspacePath: "/tmp/saved"
            ),
            expectedInteractionGeneration: expectedGeneration
        )

        XCTAssertEqual(viewModel.selectedProfileName, "work")
        XCTAssertEqual(viewModel.selectedModelID, "gpt-5.4")
        XCTAssertEqual(viewModel.selectedWorkspacePath, "/tmp/workspace")
        XCTAssertEqual(requestPaths.last, "/api/profile/switch")
        XCTAssertFalse(requestPaths.contains("/api/session/update"))
    }

    @MainActor
    func testSelectingComposerModelUpdatesOnlyTheSessionAndCarriesProviderOnSend() async throws {
        let openRouterModel = "deepseek/deepseek-chat-v3-0324:free"
        let streamClient = SpySSEStreamingClient()
        var requestPaths: [String] = []
        let viewModel = try makeViewModel(
            streamClient: streamClient,
            sessionSummary: makeSession(model: "gpt-5.4", modelProvider: nil, profile: "work")
        ) { request in
            requestPaths.append(request.url?.path ?? "")

            switch request.url?.path {
            case "/api/session/update":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["session_id"] as? String, "session-abc")
                XCTAssertEqual(body["workspace"] as? String, "/tmp/workspace")
                XCTAssertEqual(body["model"] as? String, openRouterModel)
                XCTAssertEqual(body["model_provider"] as? String, "openrouter")
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "workspace": "/tmp/workspace",
                    "model": "\(openRouterModel)",
                    "model_provider": "openrouter",
                    "profile": "work"
                  }
                }
                """, for: request)
            case "/api/chat/start":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["model"] as? String, openRouterModel)
                XCTAssertEqual(body["model_provider"] as? String, "openrouter")
                XCTAssertEqual(body["profile"] as? String, "work")
                XCTAssertEqual(body["explicit_model_pick"] as? Bool, true)
                return apiTestJSONResponse(#"{"session_id": "session-abc", "stream_id": "stream-selected"}"#, for: request)
            case "/api/default-model":
                XCTFail("Composer model selection must not save profile defaults.")
                throw URLError(.badURL)
            case "/api/reasoning":
                return apiTestJSONResponse(#"{"reasoning_effort": "medium"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.selectComposerModel(ModelCatalogOption(
            id: openRouterModel,
            displayName: "DeepSeek Chat v3 Free",
            providerID: "openrouter"
        ))
        XCTAssertEqual(viewModel.selectedModelID, openRouterModel)

        let didStart = await viewModel.sendMessage("Use the selected OpenRouter model")

        XCTAssertTrue(didStart)
        XCTAssertEqual(requestPaths, ["/api/session/update", "/api/reasoning", "/api/chat/start"])
        XCTAssertEqual(streamClient.startedURLs.count, 1)
    }

    @MainActor
    func testExplicitComposerModelPickSurvivesFailedChatStartUntilStreamStarts() async throws {
        let openRouterModel = "deepseek/deepseek-chat-v3-0324:free"
        var chatStartBodies: [[String: Any]] = []
        let viewModel = try makeViewModel(
            sessionSummary: makeSession(model: "gpt-5.4", modelProvider: nil, profile: "work")
        ) { request in
            switch request.url?.path {
            case "/api/session/update":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "workspace": "/tmp/workspace",
                    "model": "\(openRouterModel)",
                    "model_provider": "openrouter",
                    "profile": "work"
                  }
                }
                """, for: request)
            case "/api/chat/start":
                chatStartBodies.append(try XCTUnwrap(apiTestJSONBody(from: request)))
                if chatStartBodies.count == 1 {
                    return apiTestJSONResponse(#"{"session_id": "session-abc", "error": "No stream yet"}"#, for: request)
                }

                return apiTestJSONResponse("""
                {
                  "session_id": "session-abc",
                  "stream_id": "stream-second"
                }
                """, for: request)
            case "/api/reasoning":
                return apiTestJSONResponse(#"{"reasoning_effort": "medium"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.selectComposerModel(ModelCatalogOption(
            id: openRouterModel,
            displayName: "DeepSeek Chat v3 Free",
            providerID: "openrouter"
        ))

        let didStartFirstMessage = await viewModel.sendMessage("Use the explicit model")
        XCTAssertFalse(didStartFirstMessage)
        XCTAssertEqual(chatStartBodies.first?["explicit_model_pick"] as? Bool, true)

        let didStartSecondMessage = await viewModel.sendMessage("Use the same model again")
        XCTAssertTrue(didStartSecondMessage)
        XCTAssertEqual(chatStartBodies.count, 2)
        XCTAssertEqual(chatStartBodies[1]["explicit_model_pick"] as? Bool, true)
    }

    @MainActor
    func testSelectingCustomComposerModelCarriesExplicitProviderOnSend() async throws {
        let customModel = "moonshotai/kimi-k2-0905"
        let streamClient = SpySSEStreamingClient()
        var requestPaths: [String] = []
        let viewModel = try makeViewModel(
            streamClient: streamClient,
            sessionSummary: makeSession(model: "gpt-5.4", modelProvider: "openai", profile: "work")
        ) { request in
            requestPaths.append(request.url?.path ?? "")

            switch request.url?.path {
            case "/api/session/update":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["session_id"] as? String, "session-abc")
                XCTAssertEqual(body["workspace"] as? String, "/tmp/workspace")
                XCTAssertEqual(body["model"] as? String, customModel)
                XCTAssertEqual(body["model_provider"] as? String, "openrouter")
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "workspace": "/tmp/workspace",
                    "model": "\(customModel)",
                    "model_provider": "openrouter",
                    "profile": "work"
                  }
                }
                """, for: request)
            case "/api/chat/start":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["model"] as? String, customModel)
                XCTAssertEqual(body["model_provider"] as? String, "openrouter")
                XCTAssertEqual(body["profile"] as? String, "work")
                XCTAssertEqual(body["explicit_model_pick"] as? Bool, true)
                return apiTestJSONResponse(#"{"session_id": "session-abc", "stream_id": "stream-custom"}"#, for: request)
            case "/api/default-model":
                XCTFail("Custom composer models must not save Settings defaults.")
                throw URLError(.badURL)
            case "/api/reasoning":
                return apiTestJSONResponse(#"{"reasoning_effort": "medium"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.selectComposerModel(ModelCatalogOption(
            id: customModel,
            displayName: customModel,
            providerID: "openrouter"
        ))
        XCTAssertEqual(viewModel.selectedModelID, customModel)
        XCTAssertEqual(viewModel.selectedModelProviderID, "openrouter")
        XCTAssertEqual(viewModel.selectedModelTitle, "kimi-k2-0905")

        let didStart = await viewModel.sendMessage("Use the custom OpenRouter model")

        XCTAssertTrue(didStart)
        XCTAssertEqual(requestPaths, ["/api/session/update", "/api/reasoning", "/api/chat/start"])
        XCTAssertEqual(streamClient.startedURLs.count, 1)
    }

    @MainActor
    func testTypedSlashModelSelectionWithoutCatalogMatchMarksNextChatStartExplicit() async throws {
        let typedModel = "gpt-5.4-mini"
        let streamClient = SpySSEStreamingClient()
        var requestPaths: [String] = []
        let viewModel = try makeViewModel(
            streamClient: streamClient,
            sessionSummary: makeSession(model: "claude-sonnet-4", modelProvider: nil, profile: "work")
        ) { request in
            requestPaths.append(request.url?.path ?? "")

            switch request.url?.path {
            case "/api/session/update":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["session_id"] as? String, "session-abc")
                XCTAssertEqual(body["model"] as? String, typedModel)
                XCTAssertNil(body["model_provider"])
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "workspace": "/tmp/workspace",
                    "model": "\(typedModel)",
                    "profile": "work"
                  }
                }
                """, for: request)
            case "/api/chat/start":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["model"] as? String, typedModel)
                XCTAssertNil(body["model_provider"])
                XCTAssertEqual(body["profile"] as? String, "work")
                XCTAssertEqual(body["explicit_model_pick"] as? Bool, true)
                return apiTestJSONResponse(#"{"session_id": "session-abc", "stream_id": "stream-slash-model"}"#, for: request)
            case "/api/reasoning":
                return apiTestJSONResponse(#"{"reasoning_effort": "medium"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let result = await viewModel.executeSlashCommand(
            try XCTUnwrap(SlashCommandCatalog.command(named: "model")),
            args: typedModel
        )
        let didStart = await viewModel.sendMessage("Use the typed model")

        XCTAssertEqual(result, .executed(message: nil))
        XCTAssertTrue(didStart)
        XCTAssertEqual(requestPaths, ["/api/session/update", "/api/reasoning", "/api/chat/start"])
        XCTAssertEqual(streamClient.startedURLs.count, 1)
    }

    @MainActor
    func testSelectingCustomComposerModelWhenSessionUpdateFailsDoesNotMutateState() async throws {
        let customModel = "moonshotai/kimi-k2-0905"
        var requestPaths: [String] = []
        let viewModel = try makeViewModel(
            sessionSummary: makeSession(model: "gpt-5.4", modelProvider: "openai", profile: "work")
        ) { request in
            requestPaths.append(request.url?.path ?? "")

            switch request.url?.path {
            case "/api/session/update":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["session_id"] as? String, "session-abc")
                XCTAssertEqual(body["model"] as? String, customModel)
                XCTAssertEqual(body["model_provider"] as? String, "openrouter")

                let response = HTTPURLResponse(
                    url: try XCTUnwrap(request.url),
                    statusCode: 500,
                    httpVersion: nil,
                    headerFields: ["Content-Type": "application/json"]
                )
                return (try XCTUnwrap(response), Data(#"{"error":"model update failed"}"#.utf8))
            case "/api/session": return apiTestJSONResponse(#"{"session":{"session_id":"session-abc","model":"gpt-5.4","model_provider":"openai"}}"#, for: request)
            case "/api/reasoning": return apiTestJSONResponse(#"{"reasoning_effort":"medium"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.selectComposerModel(ModelCatalogOption(
            id: customModel,
            displayName: customModel,
            providerID: "openrouter"
        ))

        XCTAssertEqual(viewModel.selectedModelID, "gpt-5.4")
        XCTAssertEqual(viewModel.selectedModelProviderID, "openai")
        XCTAssertNotNil(viewModel.composerConfigurationErrorMessage)
        XCTAssertEqual(requestPaths, ["/api/session/update", "/api/session", "/api/reasoning"])
    }

    @MainActor
    func testSelectingCustomComposerModelWhileStreamingIsBlocked() async throws {
        let streamClient = SpySSEStreamingClient()
        var requestPaths: [String] = []
        let viewModel = try makeViewModel(
            streamClient: streamClient,
            sessionSummary: makeSession(model: "gpt-5.4", modelProvider: "openai", profile: "work")
        ) { request in
            requestPaths.append(request.url?.path ?? "")

            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse(#"{"session_id": "session-abc", "stream_id": "stream-active"}"#, for: request)
            case "/api/session/update":
                XCTFail("Selecting a composer model while streaming must not call session update.")
                throw URLError(.badURL)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStart = await viewModel.sendMessage("Start streaming")
        await viewModel.selectComposerModel(ModelCatalogOption(
            id: "moonshotai/kimi-k2-0905",
            displayName: "moonshotai/kimi-k2-0905",
            providerID: "openrouter"
        ))

        XCTAssertTrue(didStart)
        XCTAssertEqual(viewModel.selectedModelID, "gpt-5.4")
        XCTAssertEqual(viewModel.selectedModelProviderID, "openai")
        XCTAssertEqual(
            viewModel.composerConfigurationErrorMessage,
            "Wait for the current response to finish before changing models."
        )
        XCTAssertEqual(requestPaths, ["/api/chat/start"])
        XCTAssertEqual(streamClient.startedURLs.count, 1)
    }

    @MainActor
    func testSelectingCustomComposerModelBeforeFirstSendStaysLocal() async throws {
        let session = SessionSummary(title: "New Chat", workspace: "/tmp/workspace", profile: "work")
        var paths: [String] = []
        let viewModel = try makeViewModel(sessionSummary: session) { request in
            paths.append(request.url?.path ?? "")
            switch request.url?.path {
            case "/api/profiles": return apiTestJSONResponse(#"{"active":"work","profiles":[{"name":"work"}]}"#, for: request)
            case "/api/models": return apiTestJSONResponse(#"{"groups":[],"default_model":"gpt-5.4"}"#, for: request)
            case "/api/workspaces": return apiTestJSONResponse(#"{"workspaces":[{"path":"/tmp/workspace"}]}"#, for: request)
            case "/api/reasoning": return apiTestJSONResponse(#"{"reasoning_effort":"medium"}"#, for: request)
            case "/api/commands": return apiTestJSONResponse(#"{"commands":[]}"#, for: request)
            default: XCTFail("Choosing a draft model must not mutate or create: \(request.url?.path ?? "nil")"); throw URLError(.badURL)
            }
        }
        let chosen = await viewModel.selectComposerModel(ModelCatalogOption(
            id: "fixture/custom-model", displayName: "Fixture Custom", providerID: "fixture-provider"))
        XCTAssertTrue(chosen)
        XCTAssertFalse(viewModel.hasSession)
        XCTAssertEqual(viewModel.selectedModelID, "fixture/custom-model")
        XCTAssertEqual(viewModel.newSessionSettings.modelID, "fixture/custom-model")
        XCTAssertEqual(viewModel.newSessionSettings.modelProviderID, "fixture-provider")
        XCTAssertNil(viewModel.composerConfigurationErrorMessage)
        XCTAssertFalse(paths.contains("/api/session/new"))
        XCTAssertFalse(paths.contains("/api/session/update"))
    }

    @MainActor
    func testSelectingCustomComposerModelSessionUpdateOmittingProviderFallsBackToOptionProvider() async throws {
        let customModel = "moonshotai/kimi-k2-0905"
        var requestPaths: [String] = []
        let viewModel = try makeViewModel(
            sessionSummary: makeSession(model: "gpt-5.4", modelProvider: "openai", profile: "work")
        ) { request in
            requestPaths.append(request.url?.path ?? "")

            switch request.url?.path {
            case "/api/session/update":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["model"] as? String, customModel)
                XCTAssertEqual(body["model_provider"] as? String, "openrouter")
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "workspace": "/tmp/workspace",
                    "model": "\(customModel)",
                    "profile": "work"
                  }
                }
                """, for: request)
            case "/api/reasoning":
                return apiTestJSONResponse(#"{"reasoning_effort": "medium"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.selectComposerModel(ModelCatalogOption(
            id: customModel,
            displayName: customModel,
            providerID: "openrouter"
        ))

        XCTAssertEqual(viewModel.selectedModelID, customModel)
        XCTAssertEqual(viewModel.selectedModelProviderID, "openrouter")
        XCTAssertNil(viewModel.composerConfigurationErrorMessage)
        XCTAssertEqual(requestPaths, ["/api/session/update", "/api/reasoning"])
    }

    @MainActor
    func testSelectingComposerModelRefreshesEffortGatingAndSnapsUnsupportedEffort() async throws {
        let limitedModel = "o4-mini"
        var reasoningQueries: [[String: String?]] = []
        let viewModel = try makeViewModel(
            sessionSummary: makeSession(model: "gpt-5.4", modelProvider: "openai", profile: "work")
        ) { request in
            switch request.url?.path {
            case "/api/reasoning" where request.httpMethod == "POST":
                XCTAssertEqual(try apiTestJSONBody(from: request)["session_id"] as? String, "session-abc")
                return apiTestJSONResponse(#"{"ok": true, "reasoning_effort": "xhigh"}"#, for: request)
            case "/api/session/update":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "workspace": "/tmp/workspace",
                    "model": "\(limitedModel)",
                    "model_provider": "openai",
                    "profile": "work"
                  }
                }
                """, for: request)
            case "/api/reasoning":
                let components = URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false)
                reasoningQueries.append(Dictionary(
                    uniqueKeysWithValues: (components?.queryItems ?? []).map { ($0.name, $0.value) }
                ))
                return apiTestJSONResponse("""
                {
                  "show_reasoning": true,
                  "reasoning_effort": "high",
                  "effort_options": ["low", "medium", "high"],
                  "supports_reasoning_effort": true,
                  "supports_session_scope": true
                }
                """, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.selectReasoningEffort("xhigh")
        XCTAssertEqual(viewModel.selectedReasoningEffort, "xhigh")

        await viewModel.selectComposerModel(ModelCatalogOption(
            id: limitedModel,
            displayName: limitedModel,
            providerID: "openai"
        ))

        // The gating query is scoped to the newly selected model, never stale
        // session state (upstream #3750 class of bug).
        XCTAssertEqual(reasoningQueries.count, 2)
        XCTAssertNil(reasoningQueries[0]["model"] as Any?, "The write first checks server scope support")
        XCTAssertEqual(reasoningQueries[1]["model"], limitedModel)
        XCTAssertEqual(reasoningQueries[1]["provider"], "openai")
        XCTAssertEqual(reasoningQueries[1]["session_id"], "session-abc")
        XCTAssertEqual(viewModel.supportedReasoningEfforts, ["low", "medium", "high"])
        XCTAssertEqual(viewModel.supportsReasoningEffort, true)
        XCTAssertTrue(viewModel.showsReasoningEffortControl)
        // "xhigh" is not supported by the new model: snap to the server's
        // coerced reasoning_effort.
        XCTAssertEqual(viewModel.selectedReasoningEffort, "high")
    }

    @MainActor
    func testSelectingComposerModelHidesEffortControlWhenUnsupported() async throws {
        let viewModel = try makeViewModel(
            sessionSummary: makeSession(model: "gpt-5.4", modelProvider: "openai", profile: "work")
        ) { request in
            switch request.url?.path {
            case "/api/session/update":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "workspace": "/tmp/workspace",
                    "model": "no-effort-model",
                    "model_provider": "openai",
                    "profile": "work"
                  }
                }
                """, for: request)
            case "/api/reasoning":
                return apiTestJSONResponse("""
                {
                  "show_reasoning": true,
                  "reasoning_effort": "",
                  "effort_options": [],
                  "supports_reasoning_effort": false
                }
                """, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        XCTAssertTrue(viewModel.showsReasoningEffortControl)

        await viewModel.selectComposerModel(ModelCatalogOption(
            id: "no-effort-model",
            displayName: "no-effort-model",
            providerID: "openai"
        ))

        XCTAssertEqual(viewModel.supportedReasoningEfforts, [])
        XCTAssertEqual(viewModel.supportsReasoningEffort, false)
        XCTAssertFalse(viewModel.showsReasoningEffortControl)
    }

    @MainActor
    func testEffortGatingRefreshFailureResetsStaleGatingToFallback() async throws {
        // First switch lands restrictive gating (no effort support); the second
        // switch succeeds but its gating refresh fails. The stale "hidden"
        // gating from the first model must not stick to the new model — it
        // resets to the unknown fallback (static list, control shown).
        var reasoningCalls = 0
        var sessionModel = "gpt-5.4"
        let viewModel = try makeViewModel(
            sessionSummary: makeSession(model: "gpt-5.4", modelProvider: "openai", profile: "work")
        ) { request in
            switch request.url?.path {
            case "/api/session/update":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "workspace": "/tmp/workspace",
                    "model": "\(sessionModel)",
                    "model_provider": "openai",
                    "profile": "work"
                  }
                }
                """, for: request)
            case "/api/reasoning":
                reasoningCalls += 1
                if reasoningCalls == 1 {
                    return apiTestJSONResponse("""
                    {
                      "show_reasoning": true,
                      "reasoning_effort": "",
                      "effort_options": [],
                      "supports_reasoning_effort": false
                    }
                    """, for: request)
                }
                throw URLError(.timedOut)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        sessionModel = "no-effort-model"
        let didSelectFirst = await viewModel.selectComposerModel(ModelCatalogOption(
            id: "no-effort-model",
            displayName: "no-effort-model",
            providerID: "openai"
        ))
        XCTAssertTrue(didSelectFirst)
        XCTAssertEqual(viewModel.supportsReasoningEffort, false)
        XCTAssertFalse(viewModel.showsReasoningEffortControl)

        sessionModel = "flaky-model"
        let didSelect = await viewModel.selectComposerModel(ModelCatalogOption(
            id: "flaky-model",
            displayName: "flaky-model",
            providerID: "openai"
        ))

        // The model change still succeeds; the failed refresh drops the stale
        // gating instead of applying it to the new model.
        XCTAssertTrue(didSelect)
        XCTAssertEqual(viewModel.selectedModelID, "flaky-model")
        XCTAssertNil(viewModel.supportedReasoningEfforts)
        XCTAssertNil(viewModel.supportsReasoningEffort)
        XCTAssertTrue(viewModel.showsReasoningEffortControl)
        XCTAssertNil(viewModel.composerConfigurationErrorMessage)
    }

    @MainActor
    func testSelectedModelTitleTracksCatalogRefreshAndSelection() async throws {
        var catalogLabel = "Initial model"
        let viewModel = try makeViewModel(sessionSummary: makeSession(model: "vendor/initial", modelProvider: "custom")) { request in
            switch request.url?.path {
            case "/api/models":
                return apiTestJSONResponse("""
                {"groups":[{"provider_id":"custom","models":[
                  {"id":"vendor/initial","name":"\(catalogLabel)"},
                  {"id":"vendor/next","name":"Next model"}
                ]}]}
                """, for: request)
            case "/api/session/update":
                return apiTestJSONResponse(#"{"session":{"session_id":"session-abc","model":"vendor/next","model_provider":"custom"}}"#, for: request)
            case "/api/profiles": return apiTestJSONResponse(#"{"profiles":[]}"#, for: request)
            case "/api/workspaces": return apiTestJSONResponse(#"{"workspaces":[]}"#, for: request)
            case "/api/commands": return apiTestJSONResponse(#"{"commands":[]}"#, for: request)
            default: return apiTestJSONResponse("{}", for: request)
            }
        }
        XCTAssertEqual(viewModel.selectedModelTitle, "initial")
        await viewModel.loadComposerConfiguration()
        XCTAssertEqual(viewModel.selectedModelTitle, "Initial model")
        catalogLabel = "Renamed model"
        await viewModel.refreshModelCatalogForPickerOpen()
        XCTAssertEqual(viewModel.selectedModelTitle, "Renamed model")
        let selected = await viewModel.selectComposerModel(ModelCatalogOption(id: "vendor/next", displayName: "Next model", providerID: "custom"))
        XCTAssertTrue(selected)
        XCTAssertEqual(viewModel.selectedModelTitle, "Next model")
    }

    func testSelectedModelTitleRequiresExactProviderCatalogMatch() async throws {
        func makeConfiguredViewModel(
            model: String,
            provider: String?,
            modelsJSON: String
        ) throws -> ChatViewModel {
            try makeViewModel(
                sessionSummary: makeSession(model: model, modelProvider: provider)
            ) { request in
                switch request.url?.path {
                case "/api/profiles":
                    return apiTestJSONResponse(#"{"profiles": []}"#, for: request)
                case "/api/models":
                    return apiTestJSONResponse(modelsJSON, for: request)
                case "/api/reasoning":
                    return apiTestJSONResponse(#"{"reasoning_effort": "medium"}"#, for: request)
                case "/api/workspaces":
                    return apiTestJSONResponse(#"{"workspaces": []}"#, for: request)
                case "/api/commands":
                    return apiTestJSONResponse(#"{"commands": []}"#, for: request)
                default:
                    XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                    throw URLError(.badURL)
                }
            }
        }

        let exact = try makeConfiguredViewModel(
            model: "shared/model",
            provider: "openai",
            modelsJSON: """
            {
              "groups": [
                {
                  "name": "OpenAI",
                  "provider_id": "openai",
                  "models": [{"id": "shared/model", "name": "OpenAI Shared"}]
                },
                {
                  "name": "Anthropic",
                  "provider_id": "anthropic",
                  "models": [{"id": "shared/model", "name": "Anthropic Shared"}]
                }
              ]
            }
            """
        )

        await exact.loadComposerConfiguration()
        XCTAssertEqual(exact.selectedModelTitle, "OpenAI Shared")

        let providerMismatch = try makeConfiguredViewModel(
            model: "shared/model",
            provider: "openrouter",
            modelsJSON: """
            {
              "groups": [
                {
                  "name": "OpenAI",
                  "provider_id": "openai",
                  "models": [{"id": "shared/model", "name": "OpenAI Shared"}]
                }
              ]
            }
            """
        )

        await providerMismatch.loadComposerConfiguration()
        XCTAssertEqual(providerMismatch.selectedModelTitle, "model")

        let unknownCustom = try makeConfiguredViewModel(
            model: "vendor/custom-model",
            provider: "openrouter",
            modelsJSON: #"{"groups": []}"#
        )

        await unknownCustom.loadComposerConfiguration()
        XCTAssertEqual(unknownCustom.selectedModelTitle, "custom-model")

        // TAL-301: a stored model is bare, so its own colons stay in the title.
        let colonBearing = try makeConfiguredViewModel(
            model: "qwen3:32b",
            provider: "ollama",
            modelsJSON: #"{"groups": []}"#
        )

        await colonBearing.loadComposerConfiguration()
        XCTAssertEqual(colonBearing.selectedModelTitle, "qwen3:32b")
    }

    /// TAL-301: with a stamped catalog the title names the entry the server
    /// paired with the session, and picking that entry again is a no-op.
    @MainActor
    func testSelectedModelFollowsTheServerOptionID() async throws {
        let modelsJSON = """
        {
          "groups": [
            {"name": "Anthropic", "provider_id": "anthropic", "models": [
              {"id": "@custom:localhost:8080:m", "name": "Local M", "provider_id": "custom:localhost:8080", "bare_id": "m"}
            ]},
            {"name": "Ollama", "provider_id": "ollama", "models": [
              {"id": "@ollama:llama3:8b", "name": "Llama3 8B", "provider_id": "ollama", "bare_id": "llama3:8b"}
            ]}
          ]
        }
        """
        var updates: [[String: Any]] = []
        func makeConfiguredViewModel(
            model: String = "llama3:8b",
            provider: String = "ollama",
            optionID: String?,
            catalogJSON: String? = nil
        ) throws -> ChatViewModel {
            try makeViewModel(
                sessionSummary: makeSession(model: model, modelProvider: provider, modelOptionID: optionID)
            ) { request in
                switch request.url?.path {
                case "/api/profiles": return apiTestJSONResponse(#"{"profiles": []}"#, for: request)
                case "/api/models": return apiTestJSONResponse(catalogJSON ?? modelsJSON, for: request)
                case "/api/session/update":
                    updates.append(try apiTestJSONBody(from: request))
                    return apiTestJSONResponse(#"{"session": {"session_id": "session-abc", "model": "llama3:8b", "model_provider": "ollama", "model_option_id": "@ollama:llama3:8b"}}"#, for: request)
                case "/api/reasoning": return apiTestJSONResponse(#"{"reasoning_effort": "medium"}"#, for: request)
                case "/api/workspaces": return apiTestJSONResponse(#"{"workspaces": []}"#, for: request)
                case "/api/commands": return apiTestJSONResponse(#"{"commands": []}"#, for: request)
                default:
                    XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                    throw URLError(.badURL)
                }
            }
        }

        let paired = try makeConfiguredViewModel(optionID: "@ollama:llama3:8b")
        await paired.loadComposerConfiguration()
        XCTAssertEqual(paired.selectedModelTitle, "Llama3 8B")
        let option = try XCTUnwrap(paired.modelCatalogGroups.flatMap(\.models).first { $0.id == "@ollama:llama3:8b" })
        let changed = await paired.selectComposerModel(option)
        XCTAssertFalse(changed, "The server-selected entry is already the session's model.")

        // The server paired nothing: the app keeps the stored name instead of re-pairing it.
        let unpaired = try makeConfiguredViewModel(optionID: nil)
        await unpaired.loadComposerConfiguration()
        XCTAssertEqual(unpaired.selectedModelTitle, "llama3:8b")

        // A model that is the server's default (a profile default) takes the default's entry.
        let defaultJSON = modelsJSON.replacingOccurrences(
            of: "\"groups\":",
            with: #""default_model": "@ollama:llama3:8b", "default_bare_id": "llama3:8b", "default_provider_id": "ollama", "default_option_id": "@ollama:llama3:8b", "groups":"#
        )
        let profileDefault = try makeConfiguredViewModel(optionID: nil, catalogJSON: defaultJSON)
        await profileDefault.loadComposerConfiguration()
        XCTAssertEqual(profileDefault.selectedModelTitle, "Llama3 8B")
        XCTAssertEqual(profileDefault.selectedModelOptionID, "@ollama:llama3:8b")

        // A draft saved before drafts kept the entry id still restores its model.
        let restoring = try makeConfiguredViewModel(model: "m", provider: "custom:localhost:8080", optionID: "@custom:localhost:8080:m")
        await restoring.loadComposerConfiguration()
        await restoring.restoreDraftSettings(
            ChatDraftSettings(modelID: "llama3:8b", modelProviderID: "ollama"),
            expectedInteractionGeneration: restoring.composerConfigurationInteractionGeneration
        )
        XCTAssertEqual(updates.last?["model"] as? String, "@ollama:llama3:8b")
        XCTAssertEqual(updates.last?["model_provider"] as? String, "ollama")
        XCTAssertEqual(restoring.selectedModelOptionID, "@ollama:llama3:8b")
    }

    /// A composer `.task(id:)` that restarts while a catalog request is in flight
    /// must neither cancel the request nor let the replacement caller see an empty
    /// catalog as loaded (TAL-160).
    func testSkillSuggestionLoadIsSharedAndSurvivesACancelledCaller() async throws {
        let requests = DeferredRequests()
        let host = "tal160-skills.test"
        let requestStarted = expectation(description: "skills request started")
        DeferredMockURLProtocol.setOnRequest({ request in
            XCTAssertEqual(request.request.url?.path, "/api/skills")
            _ = requests.append(request)
            requestStarted.fulfill()
        }, forHost: host)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }

        let viewModel = try makeViewModel(
            server: URL(string: "https://\(host)")!,
            protocolClasses: [DeferredMockURLProtocol.self]
        ) { request in
            XCTFail("Synchronous handler should not receive \(request.url?.path ?? "nil")")
            throw URLError(.badURL)
        }

        let cancelledCaller = Task { @MainActor in
            await viewModel.loadSkillSlashSuggestions()
        }
        await fulfillment(of: [requestStarted], timeout: 10)
        var survivingCallerFinished = false
        let survivingCaller = Task { @MainActor in
            await viewModel.loadSkillSlashSuggestions()
            survivingCallerFinished = true
        }
        cancelledCaller.cancel()
        await drainMainActor()

        XCTAssertEqual(requests.count, 1, "Concurrent callers share one fetch")
        XCTAssertFalse(survivingCallerFinished, "A waiter must not observe completion before the fetch finishes")

        requests.request(at: 0).complete(withJSON: #"{"skills": [{"name": "Deploy", "category": "ops"}]}"#)
        await survivingCaller.value

        XCTAssertEqual(viewModel.skillSlashSuggestions.map(\.name), ["Deploy"])
        XCTAssertNil(viewModel.lastError)

        await viewModel.loadSkillSlashSuggestions()
        XCTAssertEqual(requests.count, 1, "A successful load is cached")
    }

    func testSkillSuggestionLoadRetriesAfterFailureAndCachesAnEmptyCatalog() async throws {
        let requests = DeferredRequests()
        let host = "tal160-skills-retry.test"
        DeferredMockURLProtocol.setOnRequest({ _ = requests.append($0) }, forHost: host)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }

        let viewModel = try makeViewModel(
            server: URL(string: "https://\(host)")!,
            protocolClasses: [DeferredMockURLProtocol.self]
        ) { request in
            XCTFail("Synchronous handler should not receive \(request.url?.path ?? "nil")")
            throw URLError(.badURL)
        }

        let failingCaller = Task { @MainActor in
            await viewModel.loadSkillSlashSuggestions()
        }
        try await waitUntil { requests.count == 1 }
        requests.request(at: 0).fail(with: URLError(.timedOut))
        await failingCaller.value
        XCTAssertNotNil(viewModel.lastError)

        let retryingCaller = Task { @MainActor in
            await viewModel.loadSkillSlashSuggestions()
        }
        try await waitUntil { requests.count == 2 }
        requests.request(at: 1).complete(withJSON: #"{"skills": []}"#)
        await retryingCaller.value

        XCTAssertEqual(viewModel.skillSlashSuggestions, [])
        await viewModel.loadSkillSlashSuggestions()
        XCTAssertEqual(requests.count, 2, "An empty catalog is still cached")
    }

    func testPersonalitySuggestionLoadIsSharedAndRetriesAfterFailure() async throws {
        let requests = DeferredRequests()
        let host = "tal160-personalities.test"
        DeferredMockURLProtocol.setOnRequest({ request in
            XCTAssertEqual(request.request.url?.path, "/api/personalities")
            _ = requests.append(request)
        }, forHost: host)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }

        let viewModel = try makeViewModel(
            server: URL(string: "https://\(host)")!,
            protocolClasses: [DeferredMockURLProtocol.self]
        ) { request in
            XCTFail("Synchronous handler should not receive \(request.url?.path ?? "nil")")
            throw URLError(.badURL)
        }

        let cancelledCaller = Task { @MainActor in
            await viewModel.loadPersonalitySuggestions()
        }
        try await waitUntil { requests.count == 1 }
        let survivingCaller = Task { @MainActor in
            await viewModel.loadPersonalitySuggestions()
        }
        cancelledCaller.cancel()
        await drainMainActor()
        XCTAssertEqual(requests.count, 1, "Concurrent callers share one fetch")

        requests.request(at: 0).fail(with: URLError(.timedOut))
        await survivingCaller.value
        XCTAssertNotNil(viewModel.composerConfigurationErrorMessage)
        XCTAssertEqual(viewModel.personalitySuggestions, [], "A failed load offers no client-made suggestions")

        let retryingCaller = Task { @MainActor in
            await viewModel.loadPersonalitySuggestions()
        }
        try await waitUntil { requests.count == 2 }
        requests.request(at: 1).complete(withJSON: #"{"personalities": [{"name": " Pirate"}], "autocomplete_names": ["none", "Pirate"]}"#)
        await retryingCaller.value

        XCTAssertEqual(viewModel.personalitySuggestions, ["none", "Pirate"], "Suggestions are the server's autocomplete_names")
        await viewModel.loadPersonalitySuggestions()
        XCTAssertEqual(requests.count, 2, "A successful load is cached")
    }
}


@MainActor
extension ChatViewModelSendTests {
    func testReasoningDisplayChangesWithoutHoldingTheComposerAndRollsBackOnRefusal() async throws {
        let requests = DeferredRequests()
        let server = URL(string: "https://reasoning-display-refusal.test")!
        DeferredMockURLProtocol.setOnRequest({ request in _ = requests.append(request) }, forHost: server.host!)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: server.host!) }
        let model = try makeViewModel(server: server, protocolClasses: [DeferredMockURLProtocol.self]) { _ in
            throw URLError(.badURL)
        }
        let command = try XCTUnwrap(SlashCommandCatalog.command(named: "reasoning"))
        let write = Task { await model.executeSlashCommand(command, args: "hide") }
        try await waitUntil { requests.count == 1 }
        XCTAssertFalse(model.isUpdatingComposerConfiguration, "Reasoning visibility must not hold unrelated composer controls")
        XCTAssertFalse(model.showsReasoning, "Hide must apply before the server replies")
        requests.request(at: 0).complete(withJSON: #"{"error":"Reasoning display is locked"}"#, statusCode: 400)
        let result = await write.value
        XCTAssertEqual(result, .unsupported(friendlyMessage: "The server rejected the request: Reasoning display is locked"))
        XCTAssertEqual(requests.count, 1, "A definite refusal must not replay the write")
        XCTAssertTrue(model.showsReasoning, "A refusal restores the last confirmed display choice")
    }
}

@MainActor
extension ChatViewModelSendTests {
    func testReasoningDisplayUnknownOutcomeReconcilesWithoutReplaying() async throws {
        let requests = DeferredRequests()
        let server = URL(string: "https://reasoning-display-unknown.test")!
        DeferredMockURLProtocol.setOnRequest({ request in _ = requests.append(request) }, forHost: server.host!)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: server.host!) }
        let model = try makeViewModel(server: server, protocolClasses: [DeferredMockURLProtocol.self]) { _ in throw URLError(.badURL) }
        let write = Task { await model.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "reasoning")), args: "hide") }
        try await waitUntil { requests.count == 1 }
        requests.request(at: 0).fail(with: URLError(.networkConnectionLost))
        try await waitUntil { requests.count == 2 }
        XCTAssertEqual(requests.request(at: 1).request.httpMethod, "GET")
        requests.request(at: 1).complete(withJSON: #"{"show_reasoning":false}"#)
        _ = try await write.value
        XCTAssertFalse(model.showsReasoning)
        XCTAssertEqual(requests.count, 2, "Unknown outcomes reconcile through a read, never a repeated write")
    }

    func testReasoningDisplayWritesAreOrderedAndRefusalUsesLastConfirmedChoice() async throws {
        let requests = DeferredRequests()
        let server = URL(string: "https://reasoning-display-order.test")!
        DeferredMockURLProtocol.setOnRequest({ request in _ = requests.append(request) }, forHost: server.host!)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: server.host!) }
        let model = try makeViewModel(server: server, protocolClasses: [DeferredMockURLProtocol.self]) { _ in throw URLError(.badURL) }
        let command = try XCTUnwrap(SlashCommandCatalog.command(named: "reasoning"))
        let hide = Task { await model.executeSlashCommand(command, args: "hide") }
        try await waitUntil { requests.count == 1 }
        let show = Task { await model.executeSlashCommand(command, args: "show") }
        try await waitUntil { model.showsReasoning }
        XCTAssertEqual(requests.count, 1)
        requests.request(at: 0).complete(withJSON: #"{"show_reasoning":false}"#)
        try await waitUntil { requests.count == 2 }
        XCTAssertTrue(model.showsReasoning)
        requests.request(at: 1).complete(withJSON: #"{"error":"Locked"}"#, statusCode: 400)
        _ = await hide.value
        _ = await show.value
        XCTAssertFalse(model.showsReasoning, "Refused Show restores the Hide that the server already confirmed")
    }

    func testReasoningDisplayIgnoresSessionReadThatPredatesItsWrite() async throws {
        let requests = DeferredRequests()
        let server = URL(string: "https://reasoning-display-stale.test")!
        DeferredMockURLProtocol.setOnRequest({ request in _ = requests.append(request) }, forHost: server.host!)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: server.host!) }
        let model = try makeViewModel(server: server, protocolClasses: [DeferredMockURLProtocol.self]) { _ in throw URLError(.badURL) }
        let load = Task { await model.loadMessages() }
        try await waitUntil { requests.count == 1 }
        let write = Task { await model.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "reasoning")), args: "hide") }
        try await waitUntil { requests.count == 2 }
        requests.request(at: 1).complete(withJSON: #"{"show_reasoning":false}"#)
        _ = try await write.value
        requests.request(at: 0).complete(withJSON: #"{"session":{"session_id":"session-abc","show_reasoning":true,"messages":[]}}"#)
        await load.value
        XCTAssertFalse(model.showsReasoning)
        let refresh = Task { await model.loadMessages() }
        try await waitUntil { requests.count == 3 }
        requests.request(at: 2).complete(withJSON: #"{"session":{"session_id":"session-abc","show_reasoning":true,"messages":[]}}"#)
        await refresh.value
        XCTAssertTrue(model.showsReasoning, "A fresh server decision replaces the previous confirmed choice")
    }

    func testReasoningDisplayShowRefreshesTheLoadedHistoryPrefix() async throws {
        var show = false
        var prefixReads = 0
        let model = try makeViewModel { request in
            if request.url?.path == "/api/reasoning" {
                show = true
                return apiTestJSONResponse(#"{"show_reasoning":true}"#, for: request)
            }
            guard request.url?.path == "/api/session" else { return apiTestJSONResponse("{}", for: request) }
            let before = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "msg_before" }?.value
            let offset = before == nil ? 50 : 0
            if before != nil { prefixReads += 1 }
            let rows = (offset..<(offset + 50)).map { index in
                ["role":"assistant", "message_id":"reasoning-\(index)", "content":"Answer \(index)", "reasoning":show ? "Reasoning \(index)" : ""]
            }
            let body: [String: Any] = ["session":["session_id":"session-abc", "show_reasoning":show, "messages":rows, "_messages_offset":offset, "_messages_truncated":offset > 0, "message_count":100]]
            return apiTestJSONResponse(String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self), for: request)
        }
        await model.loadMessages()
        let loaded = await model.loadOlderMessages()
        XCTAssertTrue(loaded)
        XCTAssertEqual(model.messages.count, 100)
        XCTAssertEqual(model.messages.first?.reasoning, "")
        _ = await model.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "reasoning")), args: "show")
        XCTAssertTrue(model.showsReasoning)
        XCTAssertEqual(model.messages.count, 100)
        XCTAssertEqual(model.messages.first?.reasoning, "Reasoning 0")
        XCTAssertEqual(prefixReads, 2)
    }
}

@MainActor
extension ChatViewModelSendTests {
    func testReasoningDisplayRetiresScenePageReadBeforeTheVisibilityChange() async throws {
        let requests = DeferredRequests()
        let server = URL(string: "https://reasoning-display-scene.test")!
        DeferredMockURLProtocol.setOnRequest({ request in _ = requests.append(request) }, forHost: server.host!)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: server.host!) }
        let model = try makeViewModel(server: server, protocolClasses: [DeferredMockURLProtocol.self]) { _ in throw URLError(.badURL) }
        let load = Task { await model.loadMessages() }
        try await waitUntil { requests.count == 1 }
        requests.request(at: 0).complete(withJSON: #"{"session":{"session_id":"session-abc","show_reasoning":true,"messages":[{"role":"assistant","message_id":"answer","content":"Public answer","_anchor_activity_scene":{"version":"activity_scene_v1","terminal_state":"completed","final_answer":"Public answer","activity_rows":[],"activity_rows_offset":1,"activity_rows_total":1,"activity_scene_ref":"scene"}}]}}"#)
        await load.value
        let turn = try XCTUnwrap(model.displayedTranscriptMessages.last)
        let page = Task { await model.loadEarlierSceneRows(for: turn) }
        try await waitUntil { requests.count == 2 }
        let write = Task { await model.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "reasoning")), args: "hide") }
        try await waitUntil { requests.count == 3 }
        requests.request(at: 2).complete(withJSON: #"{"show_reasoning":false}"#)
        _ = try await write.value
        requests.request(at: 1).complete(withJSON: #"{"scene_ref":"scene","rows":[{"row_id":"reasoning","role":"reasoning","order_index":0,"text":"Old private reasoning"}],"start":0,"end":1,"total":1,"complete":true}"#)
        await page.value
        XCTAssertTrue(model.earlierSceneRows.isEmpty, "A page from the old display choice must not repopulate the current scene cache")
    }
}

@MainActor
extension ChatViewModelSendTests {
    func testReasoningDisplayDropsAQueuedWriteAfterAnAccountReset() async throws {
        let requests = DeferredRequests()
        let server = URL(string: "https://reasoning-display-account.test")!
        DeferredMockURLProtocol.setOnRequest({ request in _ = requests.append(request) }, forHost: server.host!)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: server.host!) }
        let model = try makeViewModel(server: server, protocolClasses: [DeferredMockURLProtocol.self]) { _ in throw URLError(.badURL) }
        let command = try XCTUnwrap(SlashCommandCatalog.command(named: "reasoning"))
        let first = Task { await model.executeSlashCommand(command, args: "hide") }
        try await waitUntil { requests.count == 1 }
        let queued = Task { await model.executeSlashCommand(command, args: "show") }
        try await waitUntil { model.showsReasoning }
        ServerCacheGeneration.advance(for: server)
        requests.request(at: 0).complete(withJSON: #"{"show_reasoning":false}"#)
        _ = await first.value
        _ = await queued.value
        XCTAssertEqual(requests.count, 1, "A retired account must neither write nor reconcile through the new account")
    }
}

@MainActor
extension ChatViewModelSendTests {
    func testComposerModelSelectionUpdatesBeforeReplyAndReconcilesUnknownOutcomeWithoutReplay() async throws {
        for unknown in [false, true] {
            let requests = DeferredRequests()
            let server = URL(string: "https://model-selection-\(unknown).test")!
            DeferredMockURLProtocol.setOnRequest({ request in _ = requests.append(request) }, forHost: server.host!)
            defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: server.host!) }
            let model = try makeViewModel(sessionSummary: makeSession(model: "old", modelProvider: "alpha", profile: "work"),
                server: server, protocolClasses: [DeferredMockURLProtocol.self]) { _ in throw URLError(.badURL) }
            let option = ModelCatalogOption(id: "next-entry", displayName: "Next Model", providerID: "beta", bareID: "next")
            let write = Task { await model.selectComposerModel(option) }
            try await waitUntil { requests.count == 1 }
            XCTAssertEqual(model.selectedModelTitle, "Next Model", "The button must update before the model write replies")
            XCTAssertEqual(model.selectedModelID, "next")
            XCTAssertEqual(model.selectedModelProviderID, "beta")
            XCTAssertEqual(model.selectedModelOptionID, "next-entry")
            if unknown {
                requests.request(at: 0).fail(with: URLError(.networkConnectionLost))
                try await waitUntil { requests.count == 2 }
                guard requests.count == 2 else { _ = await write.value; continue }
                XCTAssertEqual(requests.request(at: 1).request.httpMethod, "GET")
                XCTAssertEqual(requests.request(at: 1).request.url?.path, "/api/session")
                requests.request(at: 1).complete(withJSON: #"{"session":{"session_id":"session-abc","model":"next","model_provider":"beta","model_option_id":"next-entry"}}"#)
                try await waitUntil { requests.count == 3 }
                guard requests.count == 3 else { write.cancel(); continue }
                XCTAssertEqual(requests.request(at: 2).request.url?.path, "/api/reasoning")
                requests.request(at: 2).complete(withJSON: #"{"reasoning_effort":"high"}"#)
            } else {
                requests.request(at: 0).complete(withJSON: #"{"error":"Model refused"}"#, statusCode: 400)
            }
            let applied = await write.value
            XCTAssertEqual(applied, unknown)
            XCTAssertEqual(model.selectedModelID, unknown ? "next" : "old")
            XCTAssertEqual(model.selectedModelProviderID, unknown ? "beta" : "alpha")
            XCTAssertEqual(requests.count, unknown ? 3 : 1, "An unknown model write must reconcile, never replay")
        }
    }
}

@MainActor
extension ChatViewModelSendTests {
    func testEffortSelectionIsOptimisticAndReconcilesOnlyUnknownWrites() async throws {
        for unknown in [false, true] {
            let requests = DeferredRequests()
            let server = URL(string: "https://effort-selection-\(unknown).test")!
            DeferredMockURLProtocol.setOnRequest({ request in _ = requests.append(request) }, forHost: server.host!)
            defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: server.host!) }
            let model = try makeViewModel(server: server, protocolClasses: [DeferredMockURLProtocol.self]) { _ in throw URLError(.badURL) }
            let previous = model.selectedReasoningEffort
            let write = Task { await model.selectReasoningEffort("high") }
            try await waitUntil { requests.count == 1 }
            XCTAssertEqual(model.selectedReasoningEffort, "high", "Effort must change before the server replies")
            requests.request(at: 0).complete(withJSON: #"{"supports_session_scope":true}"#)
            try await waitUntil { requests.count == 2 }
            if unknown {
                requests.request(at: 1).fail(with: URLError(.networkConnectionLost))
                try await waitUntil { requests.count == 3 }
                guard requests.count == 3 else { _ = await write.value; continue }
                let read = requests.request(at: 2)
                XCTAssertEqual(read.request.httpMethod, "GET")
                let query = URLComponents(url: read.request.url!, resolvingAgainstBaseURL: false)?.queryItems
                XCTAssertEqual(query?.first { $0.name == "session_id" }?.value, "session-abc")
                read.complete(withJSON: #"{"reasoning_effort":"high"}"#)
            } else { requests.request(at: 1).complete(withJSON: #"{"error":"Refused"}"#, statusCode: 400) }
            let saved = await write.value
            XCTAssertEqual(saved, unknown)
            XCTAssertEqual(model.selectedReasoningEffort, unknown ? "high" : previous)
            XCTAssertEqual(requests.count, unknown ? 3 : 2)
        }
    }

    func testMissingEffortScopeCannotConfirmAChatWriteFromTheProfileDefault() async throws {
        var reads = 0
        let model = try makeViewModel { request in
            XCTAssertEqual(request.httpMethod, "GET", "An old server must not receive a chat effort write")
            reads += 1
            return apiTestJSONResponse(#"{"reasoning_effort":"high","supports_session_scope":false}"#, for: request)
        }
        let previous = model.selectedReasoningEffort
        let saved = await model.selectReasoningEffort("high")
        XCTAssertFalse(saved, "A matching profile default is not a successful chat write")
        XCTAssertEqual(model.selectedReasoningEffort, previous)
        XCTAssertNotNil(model.composerConfigurationErrorMessage)
        XCTAssertEqual(reads, 1, "A local capability refusal has no unknown write to reconcile")
    }

    func testUnresolvedEffortReadbackRetriesOnReopenAndSameSelection() async throws {
        for recovery in ["reopen", "same", "retired", "failed-refresh", "partial-success"] {
            let retrySameSelection = recovery == "same"
            var reads = 0
            var writes = 0
            var recovered = false
            let serverEffort = retrySameSelection ? "high" : "low"
            let model = try makeViewModel { request in
                switch request.url?.path {
                case "/api/reasoning" where request.httpMethod == "POST":
                    writes += 1
                    throw URLError(.networkConnectionLost)
                case "/api/reasoning":
                    reads += 1
                    if reads == 1 { return apiTestJSONResponse(#"{"supports_session_scope":true,"reasoning_effort":"low"}"#, for: request) }
                    let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems
                    XCTAssertEqual(query?.first { $0.name == "session_id" }?.value, "session-abc")
                    guard recovered else { throw URLError(.networkConnectionLost) }
                    return apiTestJSONResponse(#"{"supports_session_scope":true,"reasoning_effort":"\#(serverEffort)"}"#, for: request)
                case "/api/models": return apiTestJSONResponse(#"{"groups":[]}"#, for: request)
                case "/api/models/live": return apiTestJSONResponse(#"{"models":[]}"#, for: request)
                case "/api/profiles": return apiTestJSONResponse(#"{"profiles":[]}"#, for: request)
                case "/api/workspaces":
                    if recovery == "partial-success" { throw URLError(.networkConnectionLost) }
                    return apiTestJSONResponse(#"{"workspaces":[]}"#, for: request)
                case "/api/commands": return apiTestJSONResponse(#"{"commands":[]}"#, for: request)
                default: XCTFail("Unexpected request: \(request.url?.path ?? "nil")"); throw URLError(.badURL)
                }
            }
            let applied = await model.selectReasoningEffort("high")
            XCTAssertFalse(applied)
            XCTAssertEqual(model.selectedReasoningEffort, "high", "A failed read-back cannot decide the unknown outcome")
            XCTAssertNotNil(model.composerConfigurationErrorMessage)
            if recovery == "retired" || recovery == "failed-refresh" {
                if recovery == "failed-refresh" {
                    await model.loadComposerConfiguration()
                    XCTAssertEqual(model.selectedReasoningEffort, "high", "A failed refresh must retain the unresolved display intent")
                }
                let before = reads
                model.suspendStreamForNavigation()
                XCTAssertNil(model.selectedReasoningEffort, "An unresolved choice must not replace the confirmed cache across ownership changes")
                await model.refreshModelCatalogForPickerOpen()
                XCTAssertEqual(reads, before, "A retired intent must not read through a new owner")
                XCTAssertEqual(writes, 1)
                continue
            }
            recovered = true
            if recovery == "partial-success" {
                await model.loadComposerConfiguration()
                XCTAssertEqual(model.selectedReasoningEffort, "low", "A successful scoped reasoning read must converge even if an unrelated catalog fails")
                XCTAssertEqual(writes, 1)
                continue
            }
            if retrySameSelection {
                let changed = await model.selectReasoningEffort("high")
                XCTAssertFalse(changed, "An already-applied choice needs only a read-back")
                XCTAssertNil(model.composerConfigurationErrorMessage)
            } else { await model.refreshModelCatalogForPickerOpen() }
            XCTAssertEqual(reads, 3, "Recovery must retry the unresolved scoped read even when the displayed effort already matches")
            XCTAssertEqual(model.selectedReasoningEffort, serverEffort)
            XCTAssertEqual(writes, 1, "Recovery must never replay the effort write")
        }
    }
}
