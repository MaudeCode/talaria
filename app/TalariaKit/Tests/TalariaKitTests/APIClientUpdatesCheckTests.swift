import XCTest
@testable import TalariaKit

final class APIClientUpdatesCheckTests: APIClientTestCase {
    func testUpdatesCheckRequestHitsEndpointAndDecodesBehindCount() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.url?.path, "/api/updates/check")

            return apiTestJSONResponse("""
            {
              "webui": {
                "name": "webui",
                "behind": 3,
                "state": "commits_behind",
                "can_apply": true,
                "current_sha": "abc1234",
                "latest_sha": "def5678",
                "branch": "master",
                "repo_url": "https://github.com/x/hermes-webui",
                "compare_url": "https://github.com/x/hermes-webui/compare/abc1234...def5678"
              },
              "agent": { "name": "agent", "behind": 0 },
              "checked_at": 1770000000
            }
            """, for: request)
        }

        let response = try await client.updatesCheck()

        XCTAssertEqual(response.webui?.behind, 3)
        XCTAssertEqual(response.webui?.currentSha, "abc1234")
        XCTAssertEqual(response.webui?.latestSha, "def5678")
        XCTAssertEqual(response.webui?.branch, "master")
        XCTAssertEqual(response.checkedAt, 1_770_000_000)
        XCTAssertEqual(response.webuiUpdateState, .updateAvailable(behind: 3))
    }

    func testForcedCheckRequestPostsForceTrueAndDecodes() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.url?.path, "/api/updates/check")

            // The forced path must send { "force": true } so upstream runs a real
            // git fetch instead of returning the cached status (issue #308).
            let body = apiTestBodyData(from: request)
            let decodedBody = try XCTUnwrap(body.flatMap {
                try? JSONSerialization.jsonObject(with: $0) as? [String: Any]
            })
            XCTAssertEqual(decodedBody["force"] as? Bool, true)

            return apiTestJSONResponse("""
            {
              "webui": { "name": "webui", "behind": 2, "state": "commits_behind", "can_apply": true },
              "checked_at": 1770000000
            }
            """, for: request)
        }

        let response = try await client.updatesCheckForced()

        XCTAssertEqual(response.webui?.behind, 2)
        XCTAssertEqual(response.forcedCheckOutcome, .updateAvailable(behind: 2))
    }

    func testForcedCheckOutcomeIsErrorWithoutAServerState() throws {
        // Every supported server sends `state` (TAL-559); a webui block without it is not trusted.
        let cases = [
            #"{ "webui": { "name": "webui", "behind": 4 } }"#,
            #"{ "webui": { "name": "webui", "behind": 0 } }"#,
            #"{ "webui": { "name": "webui", "behind": null } }"#,
            #"{ "webui": { "name": "webui", "behind": 0, "error": "fetch failed" } }"#,
            #"{ "webui": { "name": "webui", "behind": 5, "stale_check": true } }"#,
            #"{ "checked_at": 1770000000 }"#,
        ]
        for json in cases {
            let response = try decodeUpdatesCheck(json)
            XCTAssertEqual(response.forcedCheckOutcome, .error, json)
            XCTAssertEqual(response.webuiUpdateState, .unavailable, json)
        }
    }

    func testWebUpdateThatDropsTheAgentDecodesTheServerLabelAndCompatibleVersion() throws {
        let response = try decodeUpdatesCheck(String(decoding: sharedContractFixture("web-update-agent-boundary"), as: UTF8.self))

        XCTAssertEqual(response.webui?.agentSupport, "unsupported")
        XCTAssertEqual(response.webui?.agentSupportLabel, "Needs Agent v0.23.4–v0.23.6")
        XCTAssertEqual(response.webui?.agentCompatibleRef, "1.18.0")
    }

    func testWebUIUpdateStateIsUpToDateWhenTheServerSaysSo() throws {
        let response = try decodeUpdatesCheck("""
        { "webui": { "name": "webui", "behind": 0, "state": "up_to_date", "can_apply": false }, "checked_at": 1 }
        """)

        XCTAssertEqual(response.webuiUpdateState, .upToDate)
    }

    func testDisabledPayloadDegradesToUnavailable() throws {
        let response = try decodeUpdatesCheck("""
        { "disabled": true }
        """)

        XCTAssertEqual(response.disabled, true)
        XCTAssertNil(response.webui)
        XCTAssertEqual(response.webuiUpdateState, .unavailable)
        // Distinct from `.error`: the popup wording differs (checks off vs failure).
        XCTAssertEqual(response.forcedCheckOutcome, .disabled)
    }

    func testServerStateDecidesTheOutcome() throws {
        // TAL-559: the server's state and can_apply win over the raw fields.
        let cases: [(String, UpdatesCheckResponse.ForcedCheckOutcome)] = [
            (#"{ "behind": 3, "state": "commits_behind", "can_apply": true }"#, .updateAvailable(behind: 3)),
            (#"{ "behind": 0, "metadata_repair": true, "state": "finish", "can_apply": true }"#, .updateAvailable(behind: 0)),
            (#"{ "behind": 0, "state": "up_to_date", "can_apply": false }"#, .upToDate),
            (#"{ "behind": 0, "state": "off", "can_apply": false }"#, .disabled),
            (#"{ "behind": 2, "manual_update": true, "state": "manual", "can_apply": false }"#, .manual),
            (#"{ "behind": 1, "dirty": true, "state": "local_changes", "can_apply": false }"#, .manual),
            (#"{ "behind": 0, "error": "fetch failed", "state": "check_failed", "can_apply": false }"#, .error),
            (#"{ "behind": null, "state": "unknown", "can_apply": false }"#, .error),
            (#"{ "behind": 5, "stale_check": true, "state": "commits_behind", "can_apply": true }"#, .updateAvailable(behind: 5)),
        ]
        for (webui, expected) in cases {
            let response = try decodeUpdatesCheck(#"{ "webui": \#(webui) }"#)
            XCTAssertEqual(response.forcedCheckOutcome, expected, webui)
        }
    }

    func testManualServerStateShowsNoUpdateIndicator() throws {
        let response = try decodeUpdatesCheck("""
        { "webui": { "behind": 2, "manual_update": true, "state": "manual", "can_apply": false } }
        """)

        XCTAssertEqual(response.webuiUpdateState, .unavailable)
    }

    func testForcedCheckUsesAvailabilityBeforeLegacyState() throws {
        let response = try decodeUpdatesCheck("""
        { "webui": { "availability": "on_server", "state": "finish", "can_apply": true } }
        """)
        XCTAssertEqual(response.forcedCheckOutcome, .manual)
    }

    func testDisabledPayloadWithOffTargetsStaysDisabled() throws {
        let response = try decodeUpdatesCheck("""
        { "disabled": true, "webui": { "state": "off", "can_apply": false }, "agent": { "state": "off", "can_apply": false } }
        """)

        XCTAssertEqual(response.forcedCheckOutcome, .disabled)
    }

    private func decodeUpdatesCheck(_ json: String) throws -> UpdatesCheckResponse {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(UpdatesCheckResponse.self, from: Data(json.utf8))
    }
}
