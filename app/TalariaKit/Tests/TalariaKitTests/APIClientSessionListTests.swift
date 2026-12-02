import XCTest
@testable import TalariaKit

final class APIClientSessionListTests: APIClientTestCase {
    func testProfileListSuppliesReadableShortcutSubtitles() async throws {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("bootstrap-shell")) as? [String: [String: Any]])
        let shell = try XCTUnwrap(fixture["authenticated"]?["shell"] as? [String: Any])
        let profiles = try XCTUnwrap(shell["profiles"])
        let body = String(decoding: try JSONSerialization.data(withJSONObject: profiles), as: UTF8.self)
        let client = makeClient { request in
            XCTAssertEqual(request.url?.path, "/api/profiles")
            return apiTestJSONResponse(body, for: request)
        }
        let response = try await client.profiles()

        let shortcuts = try XCTUnwrap(response.profiles).compactMap { CachedProfile($0) }
        XCTAssertEqual(shortcuts.map(\.id), ["default", "scratch"])
        XCTAssertEqual(shortcuts.first?.subtitle, "Claude Sonnet 4.6 · Anthropic")
        XCTAssertNil(shortcuts.last?.subtitle)
    }

    func testFindInSessionUsesTheServerOrderedFixtureRanges() async throws {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("session-find")) as? [String: Any])
        let source = try XCTUnwrap(fixture["response"] as? [String: Any])
        let sessionID = try XCTUnwrap(source["session_id"] as? String)
        let query = try XCTUnwrap(fixture["query"] as? String)
        let responseData = try JSONSerialization.data(withJSONObject: source)
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.url?.path, "/api/session/find")
            let queryItems = request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems }
            XCTAssertEqual(queryItems, [URLQueryItem(name: "session_id", value: sessionID), URLQueryItem(name: "q", value: query)])
            return apiTestJSONResponse(String(decoding: responseData, as: UTF8.self), for: request)
        }

        let response = try await client.findInSession(id: sessionID, query: query)

        XCTAssertEqual(response.sessionId, sessionID)
        XCTAssertEqual(response.count, 3)
        XCTAssertEqual(response.matches.map(\.messageId), ["u1", "a2", "a2"])
        XCTAssertEqual(response.matches.map(\.range.start), [13, 4, 38])
        XCTAssertEqual(response.matches.map(\.range.end), [17, 8, 42])
        XCTAssertNil(response.matches.first?.block)
        XCTAssertEqual(response.matches.dropFirst().compactMap(\.block?.occurrence), [0, 0])
        XCTAssertFalse(response.truncated)
    }

    func testSessionStatusDecodesPinnedAgentRunningShape() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.url?.path, "/api/session/status")
            XCTAssertEqual(request.httpMethod, "GET")
            return apiTestJSONResponse(
                #"{"session_id":"contract-session","agent_running":true}"#,
                for: request
            )
        }

        let response = try await client.sessionStatus(id: "contract-session")

        XCTAssertEqual(response.sessionId, "contract-session")
        XCTAssertEqual(response.isStreaming, true)
    }

    func testLiveUpstreamContractResponsesDecodeWhenSupplied() throws {
        // CI and the contract runners supply the Linux probe's fixture at test time, so the build never waits for
        // the probe; they require this test to pass rather than skip.
        guard let path = ProcessInfo.processInfo.environment["TALARIA_LIVE_CONTRACT_RESPONSES"] else {
            throw XCTSkip("No live upstream responses were supplied")
        }
        let manifestData = try Data(contentsOf: URL(fileURLWithPath: path))
        let manifest = try XCTUnwrap(
            JSONSerialization.jsonObject(with: manifestData) as? [String: Any]
        )
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase

        func decode<T: Decodable>(_ type: T.Type, fixture: String) throws {
            let object = try XCTUnwrap(manifest[fixture], "Missing live fixture: \(fixture)")
            let data = try JSONSerialization.data(withJSONObject: object)
            _ = try decoder.decode(type, from: data)
        }

        try decode(HealthResponse.self, fixture: "health")
        try decode(AuthStatusResponse.self, fixture: "auth_status")
        try decode(SessionsResponse.self, fixture: "sessions")
        try decode(ProjectsResponse.self, fixture: "projects")
        try decode(WorkspacesResponse.self, fixture: "workspaces")
        try decode(WorkspaceSuggestionsResponse.self, fixture: "workspace_suggestions")
        try decode(ModelsResponse.self, fixture: "models")
        try decode(ProvidersResponse.self, fixture: "providers")
        try decode(SettingsResponse.self, fixture: "settings")
        try decode(ReasoningStatusResponse.self, fixture: "reasoning")
        try decode(ProfilesResponse.self, fixture: "profiles")
        try decode(PersonalitiesResponse.self, fixture: "personalities")
        try decode(CommandsResponse.self, fixture: "commands")
        try decode(MemoryResponse.self, fixture: "memory")
        try decode(SessionMutationResponse.self, fixture: "session_new")
        try decode(SessionResponse.self, fixture: "session_detail")
        try decode(SessionStatusResponse.self, fixture: "session_status")
        try decode(DirectoryListResponse.self, fixture: "directory_list")
        try decode(FileResponse.self, fixture: "file")
        try decode(SessionMutationResponse.self, fixture: "session_mutation")
        try decode(SessionBranchResponse.self, fixture: "session_branch")
        try decode(ChatStreamStatusResponse.self, fixture: "stream_status")

        // A release checks this App against every retained Web; one from before TAL-2120 records no logs example.
        if manifest["logs"] != nil {
            try decode(LogsResponse.self, fixture: "logs")
        }

        // A release checks this App against every retained Web; one from before TAL-367 has no such example.
        guard let clarificationExample = manifest["clarification_pending"] else { return }
        let clarificationData = try JSONSerialization.data(withJSONObject: clarificationExample)
        let clarification = try decoder.decode(ClarificationPendingResponse.self, from: clarificationData)
        let steps = try XCTUnwrap(clarification.pending?.steps)
        XCTAssertEqual(steps.count, 1)
        let step = try XCTUnwrap(steps.first)
        XCTAssertEqual(step.qid, "q0")
        XCTAssertEqual(step.question, "Which checks?")
        XCTAssertEqual(step.choices, ["unit", "ui"])
        XCTAssertTrue(step.multiSelect)
    }

    func testSessionsDecodesSnakeCaseResponse() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.url?.path, "/api/sessions")
            XCTAssertEqual(request.httpMethod, "GET")
            // The default fetch must stay parameterless so the main list request
            // (and its server-side ordering) is unchanged (issue #17).
            XCTAssertNil(request.url?.query)

            return apiTestJSONResponse("""
            {
              "sessions": [
                {
                  "session_id": "abc123",
                  "title": "Planning",
                  "workspace": "/src/talaria-main",
                  "workspace_name": "Talaria",
                  "message_count": 7,
                  "last_message_at": 1770000000,
                  "pinned": true,
                  "archived": false
                }
              ],
              "cli_count": 2,
              "archived_count": 8,
              "scheduled_session_count": 200,
              "scheduled_sessions_truncated": true,
              "webhook_session_count": 4,
              "webhook_sessions_truncated": false,
              "server_time": 1770000001,
              "server_tz": "-0400"
            }
            """, for: request)
        }

        let response = try await client.sessions()

        XCTAssertEqual(response.sessions?.first?.sessionId, "abc123")
        XCTAssertEqual(response.sessions?.first?.title, "Planning")
        XCTAssertEqual(response.sessions?.first?.workspaceName, "Talaria")
        XCTAssertEqual(response.sessions?.first?.messageCount, 7)
        XCTAssertEqual(response.sessions?.first?.lastMessageAt, 1_770_000_000)
        XCTAssertEqual(response.sessions?.first?.pinned, true)
        XCTAssertEqual(response.cliCount, 2)
        XCTAssertEqual(response.archivedCount, 8)
        XCTAssertEqual(
            response.automatedSessionCounts,
            AutomatedSessionCounts(scheduled: 200, scheduledIsPartial: true, webhook: 4, webhookIsPartial: false)
        )
    }

    /// `agent_storage` (TAL-830): each state the server reports, with its reason; nil when an older server omits it
    /// or a newer one reports a state this App does not know.
    func testSessionsDecodeTheAgentStorageState() async throws {
        let cases: [(json: String, expected: AgentStorage?)] = [
            (#""agent_storage": {"state": "ok", "reason": null},"#, AgentStorage(state: .ok, reason: nil)),
            (#""agent_storage": {"state": "corrupt", "reason": "state.db is damaged"},"#, AgentStorage(state: .corrupt, reason: "state.db is damaged")),
            (#""agent_storage": {"state": "unavailable", "reason": "state.db is locked"},"#, AgentStorage(state: .unavailable, reason: "state.db is locked")),
            (#""agent_storage": {"state": "outdated", "reason": "Upgrade hermes-agent"},"#, AgentStorage(state: .outdated, reason: "Upgrade hermes-agent")),
            (#""agent_storage": {"state": "rebuilding", "reason": null},"#, nil),
            ("", nil),
        ]
        for (field, expected) in cases {
            let client = makeClient { request in
                apiTestJSONResponse(#"{\#(field) "sessions": [{"session_id": "abc123"}]}"#, for: request)
            }

            let response = try await client.sessions()

            XCTAssertEqual(response.agentStorage, expected, field)
            XCTAssertEqual(response.sessions?.first?.sessionId, "abc123", field)
        }
    }

    func testSessionsDecodesDelegationAndReadOnlyMetadataTolerantly() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.url?.path, "/api/sessions")
            XCTAssertEqual(request.httpMethod, "GET")
            return apiTestJSONResponse("""
            {
              "sessions": [
                {
                  "session_id": "subagent-child",
                  "source_tag": "subagent",
                  "raw_source": "subagent",
                  "session_source": "other",
                  "source_label": "Subagent",
                  "source_kind": "subagent",
                  "parent_session_id": "parent-1",
                  "relationship_type": "child_session",
                  "read_only": true
                },
                {
                  "session_id": "subagent-without-flag",
                  "source_tag": "subagent",
                  "source_kind": "subagent"
                },
                {
                  "session_id": "older-server-row"
                }
              ]
            }
            """, for: request)
        }

        let response = try await client.sessions()
        let sessions = try XCTUnwrap(response.sessions)
        let child = try XCTUnwrap(sessions.first)

        XCTAssertEqual(child.sourceTag, "subagent")
        XCTAssertEqual(child.rawSource, "subagent")
        XCTAssertEqual(child.sessionSource, "other")
        XCTAssertEqual(child.sourceLabel, "Subagent")
        XCTAssertEqual(child.parentSessionId, "parent-1")
        XCTAssertEqual(child.relationshipType, "child_session")
        XCTAssertEqual(child.readOnly, true)
        XCTAssertTrue(child.isDelegatedSubagentSession)
        XCTAssertTrue(child.isSessionReadOnly)

        // TAL-312: read-only comes from the server's `read_only` alone, never from source markers.
        XCTAssertTrue(sessions[1].isDelegatedSubagentSession)
        XCTAssertFalse(sessions[1].isSessionReadOnly)
        XCTAssertNil(sessions[2].sourceTag)
        XCTAssertNil(sessions[2].parentSessionId)
        XCTAssertNil(sessions[2].readOnly)
        XCTAssertFalse(sessions[2].isDelegatedSubagentSession)
        XCTAssertFalse(sessions[2].isSessionReadOnly)
    }

    func testSessionsIncludeArchivedBuildsQueryAndDecodesMergedRows() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.url?.path, "/api/sessions")

            let components = URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false)
            let query = Dictionary(uniqueKeysWithValues: (components?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            XCTAssertEqual(query, ["include_archived": "1", "archived_limit": "50"])

            // include_archived=1 merges archived rows into the visible list;
            // each row carries an `archived` flag (upstream routes.py @312d3fab).
            return apiTestJSONResponse("""
            {
              "sessions": [
                {
                  "session_id": "visible-1",
                  "title": "Visible",
                  "archived": false
                },
                {
                  "session_id": "archived-1",
                  "title": "Old research",
                  "archived": true
                }
              ]
            }
            """, for: request)
        }

        let response = try await client.sessions(includeArchived: true, archivedLimit: 50)

        XCTAssertEqual(response.sessions?.compactMap(\.sessionId), ["visible-1", "archived-1"])
        XCTAssertEqual(response.sessions?.last?.archived, true)
        // Tolerant decoding: an older server that omits archived_count still decodes.
        XCTAssertNil(response.archivedCount)
        XCTAssertNil(response.automatedSessionCounts)
    }

    func testSessionsVisibilityOverridesStayOnTheReadRequest() async throws {
        let visibility = AutomatedSessionVisibility(
            showsCron: true,
            showsCli: false,
            showsWebhook: true,
            showsClaudeCode: false
        )
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.url?.path, "/api/sessions")

            let components = URLComponents(
                url: try XCTUnwrap(request.url),
                resolvingAgainstBaseURL: false
            )
            let query = Dictionary(
                uniqueKeysWithValues: (components?.queryItems ?? []).map {
                    ($0.name, $0.value ?? "")
                }
            )
            XCTAssertEqual(
                query,
                [
                    "show_cli_sessions": "0",
                    "show_claude_code_sessions": "0",
                    "show_cron_sessions": "1",
                    "show_webhook_sessions": "1"
                ]
            )

            return apiTestJSONResponse(#"{"sessions":[]}"#, for: request)
        }

        _ = try await client.sessions(visibility: visibility)
    }

    func testSessionSearchRequestBuildsExpectedQueryAndDecodesContentMatch() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.url?.path, "/api/sessions/search")

            let components = URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false)
            let query = Dictionary(uniqueKeysWithValues: (components?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            XCTAssertEqual(query["q"], "billing plan")
            XCTAssertEqual(query["content"], "1")
            XCTAssertEqual(query["depth"], "5")

            return apiTestJSONResponse("""
            {
              "sessions": [
                {
                  "session_id": "content-123",
                  "title": "Planning",
                  "workspace_name": "Talaria",
                  "match_type": "content",
                  "match_preview": "the [REDACTED] billing plan for caf\\u00e9",
                  "match_message_idx": 0,
                  "unexpected": "ignored"
                },
                {"session_id": "null-index", "match_type": "content", "match_message_idx": null},
                {"session_id": "old-server", "match_type": "content"}
              ],
              "query": "billing plan",
              "count": 3
            }
            """, for: request)
        }

        let response = try await client.searchSessions(query: "billing plan", content: true, depth: 5)

        XCTAssertEqual(response.query, "billing plan")
        XCTAssertEqual(response.count, 3)
        XCTAssertEqual(response.sessions?.first?.sessionId, "content-123")
        XCTAssertEqual(response.sessions?.first?.matchType, "content")
        XCTAssertEqual(response.sessions?.first?.workspaceName, "Talaria")
        XCTAssertEqual(response.sessions?.first?.matchPreview, "the [REDACTED] billing plan for café")
        let rows = try XCTUnwrap(response.sessions)
        XCTAssertEqual(rows.count, 3)
        XCTAssertEqual(rows[0].matchMessageIdx, 0)
        XCTAssertNil(rows[1].matchMessageIdx)
        XCTAssertNil(rows[2].matchMessageIdx)
    }

    func testSessionSearchDecodesEmptyQueryResponseWithoutQueryOrCount() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.url?.path, "/api/sessions/search")
            XCTAssertEqual(request.httpMethod, "GET")

            let components = URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false)
            let query = Dictionary(uniqueKeysWithValues: (components?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            XCTAssertEqual(query["q"], "")
            XCTAssertEqual(query["content"], "1")
            XCTAssertEqual(query["depth"], "5")

            return apiTestJSONResponse("""
            {
              "sessions": [
                {
                  "session_id": "abc123",
                  "title": "Planning"
                }
              ]
            }
            """, for: request)
        }

        let response = try await client.searchSessions(query: "", content: true, depth: 5)

        XCTAssertEqual(response.sessions?.first?.sessionId, "abc123")
        XCTAssertNil(response.sessions?.first?.matchType)
        XCTAssertNil(response.sessions?.first?.matchPreview)
        XCTAssertNil(response.query)
        XCTAssertNil(response.count)
    }
    /// One malformed row used to fail the whole array, so a single CLI or
    /// subagent session with a drifted field emptied the entire list and
    /// pull-to-refresh could never bring it back. Rows are decoded
    /// independently and each field is lossy, matching `SessionDetail` and
    /// `ProjectSummary`, which already worked this way.
    func testSessionListSurvivesOneMalformedRow() async throws {
        let client = makeClient { request in
            apiTestJSONResponse("""
            {"sessions": [
              {"session_id": "good-1", "title": "Fine", "message_count": 3},
              {"session_id": "drifted", "title": "Odd", "message_count": "12", "created_at": "not-a-number"},
              {"session_id": 42},
              {"title": "Missing server identity"},
              {"session_id": "   ", "title": "Blank server identity"},
              {"session_id": "good-2", "title": "Also fine"}
            ]}
            """, for: request)
        }

        let response = try await client.sessions()
        let ids = (response.sessions ?? []).compactMap(\.sessionId)

        XCTAssertEqual(response.sessions?.count, 6)
        XCTAssertEqual(ids, ["good-1", "drifted", "42", "   ", "good-2"])
        XCTAssertNil(response.sessions?[3].sessionId)
        XCTAssertEqual(response.sessions?[4].sessionId, "   ")
        XCTAssertEqual(
            response.sessions?.first(where: { $0.sessionId == "drifted" })?.messageCount,
            12,
            "A numeric string still reads as a count."
        )
        XCTAssertEqual(
            response.sessions?.first(where: { $0.sessionId == "42" })?.sessionId,
            "42",
            "A numeric id is coerced rather than dropped."
        )
    }
}
