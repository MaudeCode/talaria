import XCTest
import AVFoundation
import ImageIO
import SwiftData
import UniformTypeIdentifiers
@testable import TalariaKit

@MainActor
extension ChatViewModelSendTests {
    func testAcceptedStartAfterNavigationRemainsAcceptedWithoutAttachingAStream() async throws {
        for accepted in [true, false] {
            let requests = DeferredRequests()
            let host = "tal1080-late-start.test"
            let arrived = expectation(description: "start held before navigation")
            DeferredMockURLProtocol.setOnRequest({ request in
                _ = requests.append(request)
                arrived.fulfill()
            }, forHost: host)
            defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }
            let stream = SpySSEStreamingClient()
            let viewModel = try makeViewModel(streamClient: stream, server: URL(string: "https://\(host)")!, protocolClasses: [DeferredMockURLProtocol.self]) { _ in
                throw URLError(.badURL)
            }
            let send = Task { await viewModel.sendMessage("Submitted prompt") }
            await fulfillment(of: [arrived], timeout: 10)
            viewModel.suspendStreamForNavigation()
            requests.request(at: 0).complete(withJSON: accepted ? #"{"stream_id":"accepted-run"}"# : #"{"error":"Refused"}"#)
            let didStart = await send.value
            XCTAssertEqual(didStart, accepted, "Navigation must not turn a server-accepted send into a retryable failure")
            XCTAssertNil(viewModel.activeStreamID)
            XCTAssertTrue(stream.startedURLs.isEmpty, "An accepted late response must not reconnect the departed chat")
            XCTAssertFalse(viewModel.isStartingChat)
        }
    }

    func testHistoryResendsAcceptedAfterNavigationDoNotAttachAStream() async throws {
        for edits in [true, false] { try await assertHistoryResendWhileHeld(edits: edits, acceptedAfterNavigation: true) }
    }

    func testPendingFirstSendKeepsAttachmentCapDuringStartup() async throws {
        var uploads = 0
        let viewModel = try makeViewModel { request in
            XCTAssertEqual(request.url?.path, "/api/upload")
            uploads += 1
            return apiTestJSONResponse(#"{"filename":"intent.txt","path":"/tmp/intent.txt","size":4,"mime":"text/plain","is_image":false,"max_attachments_per_message":1}"#, for: request)
        }
        let staged = await viewModel.attachmentCoordinator.uploadAttachment(data: Data("file".utf8), filename: "intent.txt")
        let original = try XCTUnwrap(staged)
        let didStart = await viewModel.sendMessage("First prompt", waitForSession: {
            let extra = await viewModel.attachmentCoordinator.uploadAttachment(data: Data("extra".utf8), filename: "extra.txt")
            XCTAssertNil(extra, "Files already carried by the pending send still count toward the server's cap during startup")
            return false
        })
        XCTAssertFalse(didStart)
        XCTAssertEqual(uploads, 1)
        XCTAssertEqual(viewModel.attachmentCoordinator.composerAttachments.map(\.id), [original.id])
        XCTAssertTrue(viewModel.attachmentCoordinator.composerAttachments.allSatisfy(\.isReadyToSend), "Returning a failed startup's files must release its cap reservation")
    }

    func testFirstSendWaitsWithOneRowThenAdoptsAndSendsExactlyOnce() async throws {
        let requests = DeferredRequests()
        let host = "tal1080-first.test"
        let startArrived = expectation(description: "first start held")
        DeferredMockURLProtocol.setOnRequest({ request in
            switch request.request.url?.path {
            case "/api/workspaces":
                request.complete(withJSON: #"{"workspaces":[{"path":"/tmp/workspace"},{"path":"/tmp/saved"}]}"#)
                return
            case "/api/profiles": request.complete(withJSON: #"{"profiles":[],"active":"original-profile"}"#); return
            case "/api/models": request.complete(withJSON: #"{"groups":[]}"#); return
            case "/api/reasoning": request.complete(withJSON: #"{"reasoning_effort":"medium"}"#); return
            case "/api/commands": request.complete(withJSON: #"{"commands":[]}"#); return
            case "/api/session/update":
                request.complete(withJSON: #"{"session":{"session_id":"session-abc","workspace":"/tmp/saved"}}"#)
                return
            default: break
            }
            if request.request.url?.path == "/api/upload" {
                request.complete(withJSON: #"{"filename":"intent.txt","path":"/tmp/intent.txt","size":4,"mime":"text/plain","is_image":false}"#)
                return
            }
            _ = requests.append(request)
            startArrived.fulfill()
        }, forHost: host)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }
        let viewModel = try makeViewModel(sessionSummary: SessionSummary(title: "New Chat"), server: URL(string: "https://\(host)")!, protocolClasses: [DeferredMockURLProtocol.self]) { _ in
            throw URLError(.badURL)
        }
        var creation: CheckedContinuation<Bool, Never>?
        var initialFile: PendingAttachment?
        let waiting = expectation(description: "waiting for creation")
        let send = Task {
            await viewModel.sendMessage("First prompt", waitForSession: {
                await withCheckedContinuation {
                    creation = $0
                    waiting.fulfill()
                }
            }, sessionAttachments: {
                viewModel.attachmentCoordinator.composerAttachments.filter { $0.id == initialFile?.id }
            })
        }
        await fulfillment(of: [waiting], timeout: 10)
        XCTAssertEqual(viewModel.messages.compactMap(\.content), ["First prompt"])
        let rowID = viewModel.messages.first?.messageId
        XCTAssertTrue(viewModel.isStartingChat)
        XCTAssertFalse(viewModel.hasSession)
        XCTAssertNil(viewModel.activeStreamID)
        XCTAssertEqual(requests.count, 0)
        let repeated = await viewModel.sendMessage("Duplicate", waitForSession: { XCTFail("Repeated Send started creation"); return false })
        XCTAssertFalse(repeated)
        viewModel.adoptCreatedSession(try makeSession(model: "original-model", modelProvider: "original-provider", profile: "original-profile"))
        await viewModel.loadComposerConfiguration()
        await viewModel.restoreDraftSettings(
            ChatDraftSettings(workspacePath: "/tmp/saved"),
            expectedInteractionGeneration: viewModel.composerConfigurationInteractionGeneration
        )
        XCTAssertEqual(viewModel.selectedWorkspacePath, "/tmp/saved", "A pending first row must not prevent restoring its submitted configuration")
        initialFile = await viewModel.attachmentCoordinator.uploadAttachment(data: Data("file".utf8), filename: "intent.txt")
        XCTAssertNotNil(initialFile)
        let newerFile = await viewModel.attachmentCoordinator.uploadAttachment(data: Data("newer".utf8), filename: "newer.txt")
        creation?.resume(returning: true)
        await fulfillment(of: [startArrived], timeout: 10)
        let body = try apiTestJSONBody(from: requests.request(at: 0).request)
        XCTAssertEqual(body["session_id"] as? String, "session-abc")
        XCTAssertEqual(body["message"] as? String, "First prompt")
        XCTAssertEqual(body["workspace"] as? String, "/tmp/saved")
        XCTAssertEqual(body["model"] as? String, "original-model")
        XCTAssertEqual(body["model_provider"] as? String, "original-provider")
        XCTAssertEqual(body["profile"] as? String, "original-profile")
        XCTAssertEqual((body["attachments"] as? [[String: Any]])?.first?["path"] as? String, "/tmp/intent.txt")
        XCTAssertEqual((body["attachments"] as? [[String: Any]])?.count, 1)
        XCTAssertEqual(viewModel.messages.first?.attachments?.first?.name, "intent.txt")
        XCTAssertEqual(viewModel.messages.first?.messageId, rowID)
        requests.request(at: 0).complete(withJSON: #"{"stream_id":"first-stream"}"#)
        let didStart = await send.value
        XCTAssertTrue(didStart)
        XCTAssertEqual(viewModel.messages.count, 1)
        XCTAssertEqual(viewModel.activeStreamID, "first-stream")
        XCTAssertEqual(viewModel.attachmentCoordinator.composerAttachments.map(\.id), [try XCTUnwrap(newerFile).id])
    }

    func testFailedCreationAndNavigationNeverStartAPendingFirstSend() async throws {
        for leavesChat in [false, true] {
            let viewModel = try makeViewModel(sessionSummary: SessionSummary(title: "New Chat")) { _ in
                XCTFail("Uncreated or abandoned intent must not reach the server")
                throw URLError(.badURL)
            }
            var creation: CheckedContinuation<Bool, Never>?
            let waiting = expectation(description: "creation held")
            let send = Task {
                await viewModel.sendMessage("Retryable prompt", waitForSession: {
                    await withCheckedContinuation { creation = $0; waiting.fulfill() }
                })
            }
            await fulfillment(of: [waiting], timeout: 10)
            if leavesChat { viewModel.suspendStreamForNavigation() }
            creation?.resume(returning: leavesChat)
            let didStart = await send.value
            XCTAssertFalse(didStart)
            XCTAssertTrue(viewModel.messages.isEmpty)
            XCTAssertNil(viewModel.activeStreamID)
            XCTAssertFalse(viewModel.isStartingChat)
        }
    }

    func testEditShowsResendWhileStartIsHeldAndFailureKeepsTruncatedHistory() async throws {
        try await assertHistoryResendWhileHeld(edits: true)
    }

    func testRegenerateUsesPendingSendCoreWhileTruncateAndStartAreHeld() async throws {
        try await assertHistoryResendWhileHeld(edits: false)
    }

    private func assertHistoryResendWhileHeld(edits: Bool, acceptedAfterNavigation: Bool = false) async throws {
        let requests = DeferredRequests()
        let staleRequests = DeferredRequests()
        let sessionReads = LockedCounter()
        let host = "tal1080-history.test"
        let staleArrived = expectation(description: "old transcript held")
        let truncateArrived = expectation(description: "truncate held")
        let startArrived = expectation(description: "resend start held")
        DeferredMockURLProtocol.setOnRequest({ request in
            switch request.request.url?.path {
            case "/api/session":
                if sessionReads.increment() > 1 {
                    _ = staleRequests.append(request)
                    staleArrived.fulfill()
                    return
                }
                request.complete(withJSON: #"{"session":{"session_id":"session-abc","confirms_deep_truncate":true,"messages":[{"role":"user","content":"Original","message_id":"u-1"},{"role":"assistant","content":"Deleted answer","message_id":"a-1"}]}}"#)
            case "/api/session/truncate":
                _ = requests.append(request)
                truncateArrived.fulfill()
            case "/api/chat/start":
                _ = requests.append(request)
                startArrived.fulfill()
            default:
                XCTFail("Unexpected request: \(request.request.url?.path ?? "nil")")
                request.fail(with: URLError(.badURL))
            }
        }, forHost: host)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }
        let stream = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: stream, server: URL(string: "https://\(host)")!, protocolClasses: [DeferredMockURLProtocol.self]) { _ in
            throw URLError(.badURL)
        }
        await viewModel.loadMessages()
        let staleLoad = Task { await viewModel.loadMessages() }
        await fulfillment(of: [staleArrived], timeout: 10)
        let index = edits ? 0 : 1
        let context = try XCTUnwrap(viewModel.actionContext(for: viewModel.messages[index], visibleIndex: index))
        let resend = Task {
            edits ? await viewModel.editMessage(context, newText: "Edited")
                : await viewModel.regenerateAssistantResponse(context)
        }
        await fulfillment(of: [truncateArrived], timeout: 10)
        XCTAssertTrue(edits ? viewModel.isEditingMessage : viewModel.isRegeneratingMessage)
        XCTAssertEqual(viewModel.messages.compactMap(\.content), ["Original", "Deleted answer"], "History stays until the server accepts truncation")
        requests.request(at: 0).complete(withJSON: edits
            ? #"{"session":{"session_id":"session-abc","messages":[]}}"#
            : #"{"session":{"session_id":"session-abc","messages":[{"role":"user","content":"Original","message_id":"u-1"}]}}"#)
        await fulfillment(of: [startArrived], timeout: 10)
        XCTAssertEqual(viewModel.messages.compactMap(\.content), [edits ? "Edited" : "Original"], "The resend row must appear before startChat answers")
        XCTAssertTrue(viewModel.isStartingChat)
        XCTAssertNil(viewModel.activeStreamID)
        if acceptedAfterNavigation { viewModel.suspendStreamForNavigation() }
        requests.request(at: 1).complete(withJSON: acceptedAfterNavigation ? #"{"stream_id":"accepted-run"}"# : #"{"error":"Refused"}"#)
        let didStart = await resend.value
        XCTAssertEqual(didStart, acceptedAfterNavigation)
        let keptText = acceptedAfterNavigation ? [edits ? "Edited" : "Original"] : (edits ? [] : ["Original"])
        XCTAssertEqual(viewModel.messages.compactMap(\.content), keptText, "A failed resend must not resurrect server-deleted history")
        XCTAssertEqual(viewModel.messageActionErrorMessage, acceptedAfterNavigation ? nil : "Refused")
        XCTAssertEqual(viewModel.returnedComposerTexts, edits && !acceptedAfterNavigation ? ["Edited"] : [])
        XCTAssertTrue(stream.startedURLs.isEmpty)
        staleRequests.request(at: 0).complete(withJSON: #"{"session":{"session_id":"session-abc","confirms_deep_truncate":true,"messages":[{"role":"user","content":"Original","message_id":"u-1"},{"role":"assistant","content":"Deleted answer","message_id":"a-1"}]}}"#)
        await staleLoad.value
        XCTAssertEqual(viewModel.messages.compactMap(\.content), keptText, "A pre-truncate reload cannot resurrect deleted history after a failed resend")
    }

    func testSkillShortcutWithoutArgsReturnsLocalSkillInfoWithoutStartingChat() async throws {
        var didRequestSkills = false
        let viewModel = try makeViewModel { request in
            switch request.url?.path {
            case "/api/skills":
                didRequestSkills = true
                return apiTestJSONResponse("""
                {
                  "skills": [
                    {
                      "name": "Spotify",
                      "category": "media",
                      "description": "Control Spotify playback."
                    }
                  ]
                }
                """, for: request)
            case "/api/chat/start":
                XCTFail("Skill shortcut without args should not start chat.")
                throw URLError(.badURL)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let result = await viewModel.executeSkillShortcutCommand(name: "spotify", args: "")

        XCTAssertTrue(didRequestSkills)
        guard case .executed(let message) = result else {
            XCTFail("Expected local skill detail response.")
            return
        }
        let unwrappedMessage = try XCTUnwrap(message)
        XCTAssertTrue(unwrappedMessage.contains("### `/spotify`"))
        XCTAssertTrue(unwrappedMessage.contains("Control Spotify playback."))
        XCTAssertTrue(viewModel.messages.isEmpty)
        XCTAssertNil(viewModel.activeStreamID)
    }

    @MainActor
    func testSkillShortcutWithArgsStartsChatMessage() async throws {
        var startedMessage: String?
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/skills":
                return apiTestJSONResponse("""
                {
                  "skills": [
                    {
                      "name": "Spotify",
                      "category": "media",
                      "description": "Control Spotify playback."
                    }
                  ]
                }
                """, for: request)
            case "/api/chat/start":
                let data = try XCTUnwrap(apiTestBodyData(from: request))
                let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
                startedMessage = body["message"] as? String
                return apiTestJSONResponse("""
                {
                  "session_id": "session-abc",
                  "stream_id": "stream-123"
                }
                """, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let result = await viewModel.executeSkillShortcutCommand(name: "spotify", args: "check songs")

        XCTAssertEqual(result, .executed(message: nil))
        XCTAssertEqual(startedMessage, "/spotify check songs")
        XCTAssertEqual(viewModel.activeStreamID, "stream-123")
        XCTAssertEqual(streamClient.startedURLs.count, 1)
    }

    @MainActor
    func testEditUserMessageTruncatesBeforeMessageThenStartsChatWithEditedText() async throws {
        var requestPaths: [String] = []
        var truncateKeepCount: Int?
        var startedMessage: String?
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            requestPaths.append(request.url?.path ?? "")
            switch request.url?.path {
            case "/api/session":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "_messages_offset": 10,
                    "confirms_deep_truncate": true,
                    "messages": [
                      {"role": "user", "content": "First question", "timestamp": 1, "message_id": "u-10"},
                      {"role": "assistant", "content": "First answer", "timestamp": 2, "message_id": "a-11"},
                      {"role": "user", "content": "Original question", "timestamp": 3, "message_id": "u-12"},
                      {"role": "assistant", "content": "Original answer", "timestamp": 4, "message_id": "a-13"}
                    ]
                  }
                }
                """, for: request)
            case "/api/session/truncate":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["session_id"] as? String, "session-abc")
                XCTAssertEqual(body["confirm_deep_truncate"] as? Bool, false)
                XCTAssertNil(body["confirm_token"])
                truncateKeepCount = body["keep_count"] as? Int
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "_messages_offset": 10,
                    "messages": [
                      {"role": "user", "content": "First question", "timestamp": 1, "message_id": "u-10"},
                      {"role": "assistant", "content": "First answer", "timestamp": 2, "message_id": "a-11"}
                    ]
                  }
                }
                """, for: request)
            case "/api/chat/start":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["session_id"] as? String, "session-abc")
                startedMessage = body["message"] as? String
                return apiTestJSONResponse("""
                {
                  "session_id": "session-abc",
                  "stream_id": "stream-edit"
                }
                """, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.loadMessages()
        let context = try XCTUnwrap(viewModel.actionContext(for: viewModel.messages[2], visibleIndex: 2))
        let didEdit = await viewModel.editMessage(context, newText: "  Edited question  ")

        XCTAssertTrue(didEdit)
        XCTAssertNil(viewModel.deepTruncateConfirmation)
        XCTAssertEqual(requestPaths, ["/api/session", "/api/session/truncate", "/api/chat/start"])
        XCTAssertEqual(truncateKeepCount, 12)
        XCTAssertEqual(startedMessage, "Edited question")
        XCTAssertEqual(viewModel.messages.compactMap(\.content), ["First question", "First answer", "Edited question"])
        XCTAssertEqual(viewModel.activeStreamID, "stream-edit")
        XCTAssertEqual(streamClient.startedURLs.count, 1)
    }

    /// TAL-2066: the cut returns the edited message's files (`contracts/fixtures/session-truncate.json`); they go back in
    /// the composer beside the edited text, so sending sends both, and the file the server could not keep is one notice.
    @MainActor
    func testEditReturnsTheCutMessagesFilesToTheComposerWithItsText() async throws {
        let fixture = try sharedContractFixture("session-truncate")
        let returned = try XCTUnwrap(JSONSerialization.jsonObject(with: fixture) as? [String: Any])
        let file = try XCTUnwrap((returned["last_user_attachments"] as? [[String: Any]])?.first)
        var startBody: [String: Any]?
        let viewModel = try makeViewModel(streamClient: SpySSEStreamingClient()) { request in
            switch request.url?.path {
            case "/api/session":
                return apiTestJSONResponse("""
                {"session": {"session_id": "session-abc", "confirms_deep_truncate": true, "messages": [
                  {"role": "user", "content": "Look at this", "timestamp": 1, "message_id": "u-0"}
                ]}}
                """, for: request)
            case "/api/session/truncate":
                return (HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, fixture)
            case "/api/file/raw":
                return apiTestJSONResponse(#"{"error": "not found"}"#, statusCode: 404, for: request)
            case "/api/chat/start":
                startBody = try apiTestJSONBody(from: request)
                return apiTestJSONResponse(#"{"session_id": "session-abc", "stream_id": "stream-edit"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.loadMessages()
        let context = try XCTUnwrap(viewModel.actionContext(for: viewModel.messages[0], visibleIndex: 0))
        let didEdit = await viewModel.editMessage(context, newText: "Edited question")

        XCTAssertTrue(didEdit)
        XCTAssertNil(startBody)
        XCTAssertEqual(viewModel.attachmentCoordinator.composerAttachments.map(\.path), [file["path"] as? String])
        XCTAssertEqual(viewModel.attachmentCoordinator.composerAttachments.map(\.name), [file["filename"] as? String])
        XCTAssertEqual(viewModel.attachmentCoordinator.composerAttachments.map(\.isImage), [true])
        let dropped = try XCTUnwrap(returned["dropped_attachment_count"] as? Int)
        XCTAssertEqual(viewModel.currentNotice?.text, "Attachments no longer available: \(dropped)")
        let text = viewModel.takeReturnedComposerTexts()
        XCTAssertEqual(text, ["Edited question"])

        let didSend = await viewModel.sendMessage(text.joined())

        XCTAssertTrue(didSend)
        XCTAssertEqual(startBody?["message"] as? String, "Edited question")
        let sent = try XCTUnwrap(startBody?["attachments"] as? [[String: Any]])
        XCTAssertEqual(sent.map { $0["path"] as? String }, [file["path"] as? String])
        XCTAssertTrue(viewModel.attachmentCoordinator.composerAttachments.isEmpty)
    }

    /// TAL-929: the server holds a cut of more than one user turn; nothing changes until the confirmed resend.
    @MainActor
    func testDeepEditWaitsForServerConfirmationThenResendsWithItsToken() async throws {
        var truncateTokens: [String?] = []
        var startedMessage: String?
        let viewModel = try makeViewModel(streamClient: SpySSEStreamingClient()) { request in
            switch request.url?.path {
            case "/api/session":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "confirms_deep_truncate": true,
                    "messages": [
                      {"role": "user", "content": "First question", "timestamp": 1, "message_id": "u-0"},
                      {"role": "assistant", "content": "First answer", "timestamp": 2, "message_id": "a-1"},
                      {"role": "user", "content": "Second question", "timestamp": 3, "message_id": "u-2"},
                      {"role": "assistant", "content": "Second answer", "timestamp": 4, "message_id": "a-3"}
                    ]
                  }
                }
                """, for: request)
            case "/api/session/truncate":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["keep_count"] as? Int, 0)
                let token = body["confirm_token"] as? String
                XCTAssertEqual(body["confirm_deep_truncate"] as? Bool, token != nil)
                truncateTokens.append(token)
                return apiTestJSONResponse(token == "rows-1"
                    ? #"{"ok": true, "session": {"session_id": "session-abc", "messages": []}}"#
                    : #"{"ok": false, "confirm_required": true, "discard_user_turns": 2, "discard_messages": 3, "confirm_token": "rows-1"}"#,
                    for: request)
            case "/api/chat/start":
                startedMessage = try XCTUnwrap(apiTestJSONBody(from: request))["message"] as? String
                return apiTestJSONResponse(#"{"session_id": "session-abc", "stream_id": "stream-edit"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.loadMessages()
        let context = try XCTUnwrap(viewModel.actionContext(for: viewModel.messages[0], visibleIndex: 0))
        let didEdit = await viewModel.editMessage(context, newText: "Edited question")

        XCTAssertFalse(didEdit)
        let confirmation = try XCTUnwrap(viewModel.deepTruncateConfirmation)
        XCTAssertEqual(confirmation.discardMessages, 3)
        XCTAssertEqual(confirmation.action, .edit(newText: "Edited question"))
        XCTAssertEqual(viewModel.messages.count, 4)
        XCTAssertNil(startedMessage)
        XCTAssertNil(viewModel.messageActionErrorMessage)

        let didConfirm = await viewModel.confirmDeepTruncate(confirmation)

        XCTAssertTrue(didConfirm)
        XCTAssertNil(viewModel.deepTruncateConfirmation)
        XCTAssertEqual(truncateTokens, [nil, "rows-1"])
        XCTAssertEqual(startedMessage, "Edited question")
        XCTAssertEqual(viewModel.messages.compactMap(\.content), ["Edited question"])
        XCTAssertEqual(viewModel.activeStreamID, "stream-edit")
    }

    @MainActor
    func testDeepRegenerateIsHeldUntilConfirmedAndCancelKeepsTranscript() async throws {
        var truncateFlags: [Bool] = []
        let viewModel = try makeViewModel(streamClient: SpySSEStreamingClient()) { request in
            switch request.url?.path {
            case "/api/session":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "confirms_deep_truncate": true,
                    "messages": [
                      {"role": "user", "content": "First question", "timestamp": 1, "message_id": "u-0"},
                      {"role": "assistant", "content": "First answer", "timestamp": 2, "message_id": "a-1"},
                      {"role": "user", "content": "Second question", "timestamp": 3, "message_id": "u-2"},
                      {"role": "assistant", "content": "Second answer", "timestamp": 4, "message_id": "a-3"},
                      {"role": "user", "content": "Third question", "timestamp": 5, "message_id": "u-4"},
                      {"role": "assistant", "content": "Third answer", "timestamp": 6, "message_id": "a-5"}
                    ]
                  }
                }
                """, for: request)
            case "/api/session/truncate":
                truncateFlags.append(try XCTUnwrap(apiTestJSONBody(from: request)["confirm_deep_truncate"] as? Bool))
                return apiTestJSONResponse(#"{"ok": false, "confirm_required": true, "discard_user_turns": 2, "discard_messages": 4, "confirm_token": "rows-1"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.loadMessages()
        let context = try XCTUnwrap(viewModel.actionContext(for: viewModel.messages[1], visibleIndex: 1))
        let didRegenerate = await viewModel.regenerateAssistantResponse(context)

        XCTAssertFalse(didRegenerate)
        XCTAssertEqual(viewModel.deepTruncateConfirmation?.action, .regenerate)
        XCTAssertEqual(viewModel.deepTruncateConfirmation?.discardMessages, 4)
        viewModel.cancelDeepTruncate()
        XCTAssertNil(viewModel.deepTruncateConfirmation)
        XCTAssertEqual(truncateFlags, [false])
        XCTAssertEqual(viewModel.messages.count, 6)
    }

    /// An older server cuts at once, so the App asks first with its own count, then sends the cut (TAL-929).
    @MainActor
    func testOlderServerEditAsksWithThisDevicesCountBeforeCutting() async throws {
        var requestPaths: [String] = []
        let viewModel = try makeViewModel(streamClient: SpySSEStreamingClient()) { request in
            requestPaths.append(request.url?.path ?? "")
            switch request.url?.path {
            case "/api/session":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "messages": [
                      {"role": "user", "content": "First question", "timestamp": 1, "message_id": "u-0"},
                      {"role": "assistant", "content": "First answer", "timestamp": 2, "message_id": "a-1"},
                      {"role": "user", "content": "Second question", "timestamp": 3, "message_id": "u-2"},
                      {"role": "assistant", "content": "Second answer", "timestamp": 4, "message_id": "a-3"}
                    ]
                  }
                }
                """, for: request)
            case "/api/session/truncate":
                return apiTestJSONResponse(#"{"session": {"session_id": "session-abc", "messages": []}}"#, for: request)
            case "/api/chat/start":
                return apiTestJSONResponse(#"{"session_id": "session-abc", "stream_id": "stream-edit"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.loadMessages()
        let context = try XCTUnwrap(viewModel.actionContext(for: viewModel.messages[0], visibleIndex: 0))
        let didEdit = await viewModel.editMessage(context, newText: "Edited question")

        XCTAssertFalse(didEdit)
        XCTAssertEqual(requestPaths, ["/api/session"])
        let confirmation = try XCTUnwrap(viewModel.deepTruncateConfirmation)
        XCTAssertEqual(confirmation.discardMessages, 3)

        let didConfirm = await viewModel.confirmDeepTruncate(confirmation)

        XCTAssertTrue(didConfirm)
        XCTAssertEqual(requestPaths, ["/api/session", "/api/session/truncate", "/api/chat/start"])
    }

    /// A reload from a server that no longer says it holds deep cuts (a rollback) brings the device's prompt back (TAL-929).
    @MainActor
    func testReloadWithoutTheCapabilityAsksOnTheDeviceAgain() async throws {
        var detailLoads = 0
        var requestPaths: [String] = []
        let viewModel = try makeViewModel(streamClient: SpySSEStreamingClient()) { request in
            requestPaths.append(request.url?.path ?? "")
            switch request.url?.path {
            case "/api/session":
                detailLoads += 1
                let capability = detailLoads == 1 ? #""confirms_deep_truncate": true,"# : ""
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    \(capability)
                    "messages": [
                      {"role": "user", "content": "First question", "timestamp": 1, "message_id": "u-0"},
                      {"role": "assistant", "content": "First answer", "timestamp": 2, "message_id": "a-1"},
                      {"role": "user", "content": "Second question", "timestamp": 3, "message_id": "u-2"},
                      {"role": "assistant", "content": "Second answer", "timestamp": 4, "message_id": "a-3"}
                    ]
                  }
                }
                """, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.loadMessages()
        await viewModel.loadMessages()
        let context = try XCTUnwrap(viewModel.actionContext(for: viewModel.messages[0], visibleIndex: 0))
        let didEdit = await viewModel.editMessage(context, newText: "Edited question")

        XCTAssertFalse(didEdit)
        XCTAssertEqual(requestPaths, ["/api/session", "/api/session"])
        XCTAssertEqual(viewModel.deepTruncateConfirmation?.discardMessages, 3)
    }

    @MainActor
    func testRegenerateAssistantResponseUsesPrecedingUserAndTruncatesAtAssistantIndex() async throws {
        var truncateKeepCount: Int?
        var startedMessage: String?
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/session":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "_messages_offset": 5,
                    "messages": [
                      {"role": "user", "content": "First question", "timestamp": 1, "message_id": "u-5"},
                      {"role": "assistant", "content": "First answer", "timestamp": 2, "message_id": "a-6"},
                      {"role": "user", "content": "Second question", "timestamp": 3, "message_id": "u-7"},
                      {"role": "assistant", "content": "Second answer", "timestamp": 4, "message_id": "a-8"}
                    ]
                  }
                }
                """, for: request)
            case "/api/session/truncate":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                truncateKeepCount = body["keep_count"] as? Int
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "_messages_offset": 5,
                    "messages": [
                      {"role": "user", "content": "First question", "timestamp": 1, "message_id": "u-5"},
                      {"role": "assistant", "content": "First answer", "timestamp": 2, "message_id": "a-6"},
                      {"role": "user", "content": "Second question", "timestamp": 3, "message_id": "u-7"}
                    ]
                  }
                }
                """, for: request)
            case "/api/chat/start":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                startedMessage = body["message"] as? String
                return apiTestJSONResponse("""
                {
                  "session_id": "session-abc",
                  "stream_id": "stream-regen"
                }
                """, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.loadMessages()
        let context = try XCTUnwrap(viewModel.actionContext(for: viewModel.messages[3], visibleIndex: 3))
        let didRegenerate = await viewModel.regenerateAssistantResponse(context)

        XCTAssertTrue(didRegenerate)
        XCTAssertEqual(truncateKeepCount, 8)
        XCTAssertEqual(startedMessage, "Second question")
        XCTAssertEqual(viewModel.messages.compactMap(\.content), ["First question", "First answer", "Second question"])
        XCTAssertEqual(viewModel.activeStreamID, "stream-regen")
        XCTAssertEqual(streamClient.startedURLs.count, 1)
    }

    /// TAL-2952: the cut names its turn's prompt, and Regenerate resends that rather than the text this device shows.
    @MainActor
    func testRegenerateResendsThePromptTheServerNamesForTheCutTurn() async throws {
        var startedMessage: String?
        let viewModel = try makeViewModel(streamClient: SpySSEStreamingClient()) { request in
            switch request.url?.path {
            case "/api/session":
                return apiTestJSONResponse("""
                {"session": {"session_id": "session-abc", "messages": [
                  {"role": "user", "content": "Question", "timestamp": 1, "message_id": "u-0"},
                  {"role": "assistant", "content": "Answer", "timestamp": 2, "message_id": "a-1"}
                ]}}
                """, for: request)
            case "/api/session/truncate":
                return apiTestJSONResponse("""
                {"ok": true, "last_user_text": "Question\\n\\n[Attached files: /tmp/notes.txt]", "session": {"session_id": "session-abc", "messages": [
                  {"role": "user", "content": "Question", "timestamp": 1, "message_id": "u-0"}
                ]}}
                """, for: request)
            case "/api/chat/start":
                startedMessage = try XCTUnwrap(apiTestJSONBody(from: request))["message"] as? String
                return apiTestJSONResponse(#"{"session_id": "session-abc", "stream_id": "stream-regen"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.loadMessages()
        let context = try XCTUnwrap(viewModel.actionContext(for: viewModel.messages[1], visibleIndex: 1))
        let didRegenerate = await viewModel.regenerateAssistantResponse(context)

        XCTAssertTrue(didRegenerate)
        XCTAssertEqual(startedMessage, "Question\n\n[Attached files: /tmp/notes.txt]")
    }

    /// The list row said nothing about read-only; the loaded detail is authoritative.
    @MainActor
    func testReadOnlySessionRejectsEditAndRegenerateWithoutTruncating() async throws {
        let viewModel = try makeViewModel { request in
            switch request.url?.path {
            case "/api/session":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "read_only": true,
                    "messages": [
                      {"role": "user", "content": "Question", "timestamp": 1, "message_id": "u-1"},
                      {"role": "assistant", "content": "Answer", "timestamp": 2, "message_id": "a-2"}
                    ]
                  }
                }
                """, for: request)
            default:
                XCTFail("Read-only session must not mutate the transcript: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        XCTAssertFalse(viewModel.isSessionReadOnly)
        await viewModel.loadMessages()
        XCTAssertTrue(viewModel.isSessionReadOnly)
        let userContext = try XCTUnwrap(viewModel.actionContext(for: viewModel.messages[0], visibleIndex: 0))
        let assistantContext = try XCTUnwrap(viewModel.actionContext(for: viewModel.messages[1], visibleIndex: 1))

        let didEdit = await viewModel.editMessage(userContext, newText: "Edited")
        XCTAssertFalse(didEdit)
        XCTAssertEqual(viewModel.messageActionErrorMessage, "This session is view-only and can't be edited.")

        let didRegenerate = await viewModel.regenerateAssistantResponse(assistantContext)
        XCTAssertFalse(didRegenerate)
        XCTAssertEqual(viewModel.messageActionErrorMessage, "This session is view-only and can't be regenerated.")
        XCTAssertEqual(viewModel.messages.compactMap(\.content), ["Question", "Answer"])
        XCTAssertNil(viewModel.activeStreamID)
    }

    @MainActor
    func testLoadedDetailRefreshesStaleReadOnlySeedFromTheListRow() async throws {
        let viewModel = try makeViewModel(sessionSummary: makeSession(readOnly: true)) { request in
            XCTAssertEqual(request.url?.path, "/api/session")
            return apiTestJSONResponse(#"{"session": {"session_id": "session-abc", "read_only": false, "messages": []}}"#, for: request)
        }

        XCTAssertTrue(viewModel.isSessionReadOnly)
        await viewModel.loadMessages()
        XCTAssertFalse(viewModel.isSessionReadOnly)
    }

    /// A superseded load's response arriving last must not overwrite the
    /// read-only flag the accepted load applied.
    @MainActor
    func testSupersededLoadResponseDoesNotOverwriteReadOnlyState() async throws {
        let requests = DeferredRequests()
        let host = "tal152-readonly-overlap.test"
        let firstRequestStarted = expectation(description: "first session request started")
        let secondRequestStarted = expectation(description: "second session request started")
        DeferredMockURLProtocol.setOnRequest({ request in
            XCTAssertEqual(request.request.url?.path, "/api/session")
            (requests.append(request) == 1 ? firstRequestStarted : secondRequestStarted).fulfill()
        }, forHost: host)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }

        let viewModel = try makeViewModel(
            server: URL(string: "https://\(host)")!,
            protocolClasses: [DeferredMockURLProtocol.self]
        ) { request in
            XCTFail("Synchronous handler should not receive \(request.url?.path ?? "nil")")
            throw URLError(.badURL)
        }
        let olderLoad = Task { @MainActor in await viewModel.loadMessages() }
        await fulfillment(of: [firstRequestStarted], timeout: 10)
        let newerLoad = Task { @MainActor in await viewModel.loadMessages() }
        await fulfillment(of: [secondRequestStarted], timeout: 10)

        requests.request(at: 1).complete(withJSON: #"{"session": {"session_id": "session-abc", "read_only": true, "messages": []}}"#)
        await newerLoad.value
        XCTAssertTrue(viewModel.isSessionReadOnly)

        requests.request(at: 0).complete(withJSON: #"{"session": {"session_id": "session-abc", "read_only": false, "messages": []}}"#)
        await olderLoad.value
        XCTAssertTrue(viewModel.isSessionReadOnly)
    }

    @MainActor
    func testForkFromMessageUsesKeepCountThroughMessageAndHandlesMissingForkID() async throws {
        var branchBodies: [[String: Any]] = []
        let viewModel = try makeViewModel { request in
            switch request.url?.path {
            case "/api/session":
                let components = URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false)
                let query = Dictionary(uniqueKeysWithValues: (components?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
                if query["session_id"] == "fork-123" {
                    return apiTestJSONResponse("""
                    {
                      "session": {
                        "session_id": "fork-123",
                        "title": "Forked thread"
                      }
                    }
                    """, for: request)
                }

                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "_messages_offset": 4,
                    "messages": [
                      {"role": "user", "content": "Question", "timestamp": 1, "message_id": "u-4"},
                      {"role": "assistant", "content": "Answer", "timestamp": 2, "message_id": "a-5"}
                    ]
                  }
                }
                """, for: request)
            case "/api/session/branch":
                branchBodies.append(try XCTUnwrap(apiTestJSONBody(from: request)))
                if branchBodies.count == 1 {
                    return apiTestJSONResponse("""
                    {
                      "session_id": "fork-123",
                      "parent_session_id": "session-abc"
                    }
                    """, for: request)
                }

                return apiTestJSONResponse("""
                {
                  "error": "Could not fork"
                }
                """, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        await viewModel.loadMessages()
        let context = try XCTUnwrap(viewModel.actionContext(for: viewModel.messages[1], visibleIndex: 1))
        let forked = await viewModel.forkFromMessage(context)
        let missingID = await viewModel.forkFromMessage(context)

        XCTAssertEqual(branchBodies.count, 2)
        XCTAssertEqual(branchBodies[0]["session_id"] as? String, "session-abc")
        XCTAssertEqual(branchBodies[0]["keep_count"] as? Int, 6)
        XCTAssertEqual(forked?.sessionId, "fork-123")
        XCTAssertNil(missingID)
        XCTAssertEqual(viewModel.messageActionErrorMessage, "Could not fork")
    }

    @MainActor
    func testUndoSlashCommandCallsServerThenReloadsMessages() async throws {
        var requestPaths: [String] = []
        let viewModel = try makeViewModel { request in
            requestPaths.append(request.url?.path ?? "")
            switch request.url?.path {
            case "/api/session/undo":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["session_id"] as? String, "session-abc")
                return apiTestJSONResponse("""
                {
                  "ok": true,
                  "removed_count": 2,
                  "changed_files": []
                }
                """, for: request)
            case "/api/session":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "messages": [
                      {"role": "user", "content": "Remaining message", "timestamp": 1, "message_id": "u-1"}
                    ]
                  }
                }
                """, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let result = await viewModel.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "undo")))

        XCTAssertEqual(result, .executed(message: nil))
        XCTAssertEqual(requestPaths, ["/api/session/undo", "/api/session"])
        XCTAssertEqual(viewModel.messages.compactMap(\.content), ["Remaining message"])
    }

    /// TAL-2071: the files the undone turns changed are on disk still, so the undo result names them.
    @MainActor
    func testUndoSlashCommandNamesTheFilesTheUndoneTurnsChanged() async throws {
        let viewModel = try makeViewModel { request in
            switch request.url?.path {
            case "/api/session/undo":
                return apiTestJSONResponse(#"{"ok": true, "removed_count": 2, "removed_preview": "Edit", "changed_files": ["notes.txt", "src/a`b.ts"]}"#, for: request)
            case "/api/session":
                return apiTestJSONResponse(#"{"session": {"session_id": "session-abc", "messages": []}}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let result = await viewModel.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "undo")))

        XCTAssertEqual(result, .executed(message: "The undone turns changed these files:\n\n- `notes.txt`\n- `` src/a`b.ts ``"))
    }

    @MainActor
    func testUndoSlashCommandIsBlockedWhileStreaming() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse("""
                {
                  "session_id": "session-abc",
                  "stream_id": "stream-123"
                }
                """, for: request)
            case "/api/session/undo":
                XCTFail("Undo should not call the server while streaming.")
                throw URLError(.badURL)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStart = await viewModel.sendMessage("Keep working")
        XCTAssertTrue(didStart)
        let result = await viewModel.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "undo")))

        XCTAssertEqual(result, .unsupported(friendlyMessage: "Wait for the current response to finish before undoing messages."))
    }

    @MainActor
    func testRetrySlashCommandReloadsTruncatedSessionThenStartsChatWithLastUserText() async throws {
        var requestPaths: [String] = []
        var startedMessage: String?
        var startedToken: String?
        var startedAttachments: [[String: String]]?
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            requestPaths.append(request.url?.path ?? "")
            switch request.url?.path {
            case "/api/session/retry":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                XCTAssertEqual(body["session_id"] as? String, "session-abc")
                return apiTestJSONResponse("""
                {
                  "ok": true,
                  "last_user_text": "Summarize the logs",
                  "last_user_attachments": [{"filename": "notes.txt", "path": "/tmp/notes.txt"}],
                  "retry_token": "held-prompt",
                  "removed_count": 2
                }
                """, for: request)
            case "/api/session":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "messages": [
                      {"role": "user", "content": "Earlier message", "timestamp": 1, "message_id": "u-1"}
                    ]
                  }
                }
                """, for: request)
            case "/api/chat/start":
                let body = try XCTUnwrap(apiTestJSONBody(from: request))
                startedMessage = body["message"] as? String
                startedToken = body["retry_token"] as? String
                startedAttachments = body["attachments"] as? [[String: String]]
                return apiTestJSONResponse("""
                {
                  "session_id": "session-abc",
                  "stream_id": "stream-retry"
                }
                """, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let result = await viewModel.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "retry")))

        XCTAssertEqual(result, .executed(message: nil))
        XCTAssertEqual(requestPaths, ["/api/session/retry", "/api/session", "/api/chat/start"])
        XCTAssertEqual(startedMessage, "Summarize the logs")
        XCTAssertEqual(startedToken, "held-prompt")
        XCTAssertEqual(startedAttachments, [["filename": "notes.txt", "path": "/tmp/notes.txt"]])
        XCTAssertEqual(viewModel.messages.compactMap(\.content), ["Earlier message", "Summarize the logs"])
        XCTAssertEqual(viewModel.activeStreamID, "stream-retry")
        XCTAssertEqual(streamClient.startedURLs.count, 1)
    }

    @MainActor
    func testRetrySlashCommandHandlesMissingLastUserTextAndMissingStreamID() async throws {
        var retryCount = 0
        var startCount = 0
        let viewModel = try makeViewModel { request in
            switch request.url?.path {
            case "/api/session/retry":
                retryCount += 1
                if retryCount == 1 {
                    return apiTestJSONResponse("""
                    {
                      "ok": true,
                      "removed_count": 2
                    }
                    """, for: request)
                }

                return apiTestJSONResponse("""
                {
                  "ok": true,
                  "last_user_text": "Try again",
                  "removed_count": 2
                }
                """, for: request)
            case "/api/session":
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "messages": []
                  }
                }
                """, for: request)
            case "/api/chat/start":
                startCount += 1
                return apiTestJSONResponse("""
                {
                  "session_id": "session-abc",
                  "error": "No stream"
                }
                """, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let retry = try XCTUnwrap(SlashCommandCatalog.command(named: "retry"))
        let missingTextResult = await viewModel.executeSlashCommand(retry)
        let missingStreamResult = await viewModel.executeSlashCommand(retry)

        XCTAssertEqual(
            missingTextResult,
            .unsupported(friendlyMessage: "The server did not return a message to retry.")
        )
        XCTAssertEqual(
            missingStreamResult,
            .unsupported(friendlyMessage: "No stream")
        )
        XCTAssertEqual(startCount, 1)
        XCTAssertNil(viewModel.activeStreamID)
    }

    @MainActor
    func testRetrySlashCommandFallbackLoadDoesNotWaitOnItself() async throws {
        var requestPaths: [String] = []
        var sessionRequestCount = 0
        let viewModel = try makeViewModel { request in
            requestPaths.append(request.url?.path ?? "")
            switch request.url?.path {
            case "/api/session/retry":
                return apiTestJSONResponse("""
                {
                  "ok": true,
                  "last_user_text": "Try again",
                  "removed_count": 2
                }
                """, for: request)
            case "/api/session":
                sessionRequestCount += 1
                if sessionRequestCount == 1 {
                    return apiTestJSONResponse("{}", for: request)
                }
                return apiTestJSONResponse("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "messages": [
                      {"role": "user", "content": "Earlier message", "timestamp": 1, "message_id": "u-1"}
                    ]
                  }
                }
                """, for: request)
            case "/api/chat/start":
                return apiTestJSONResponse("""
                {
                  "session_id": "session-abc",
                  "stream_id": "stream-retry"
                }
                """, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let result = await viewModel.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "retry")))

        XCTAssertEqual(result, .executed(message: nil))
        XCTAssertEqual(requestPaths, ["/api/session/retry", "/api/session", "/api/session", "/api/chat/start"])
        XCTAssertEqual(viewModel.messages.compactMap(\.content), ["Earlier message", "Try again"])
        XCTAssertEqual(viewModel.activeStreamID, "stream-retry")
    }

    @MainActor
    func testRetrySlashCommandInvalidatesOlderReloadBeforeReplacingTranscript() async throws {
        let requests = DeferredRequests()
        let host = "tal116-retry-overlap.test"
        let outerSessionRequestStarted = expectation(description: "outer session request started")
        let retryRequestStarted = expectation(description: "retry request started")
        let retrySessionRequestStarted = expectation(description: "retry session request started")
        let chatStartRequestStarted = expectation(description: "chat start request started")
        DeferredMockURLProtocol.setOnRequest({ request in
            let requestCount = requests.append(request)
            switch request.request.url?.path {
            case "/api/session":
                (requestCount == 1 ? outerSessionRequestStarted : retrySessionRequestStarted).fulfill()
            case "/api/session/retry":
                retryRequestStarted.fulfill()
            case "/api/chat/start":
                chatStartRequestStarted.fulfill()
            default:
                XCTFail("Unexpected request path: \(request.request.url?.path ?? "nil")")
            }
        }, forHost: host)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }

        let viewModel = try makeViewModel(
            server: URL(string: "https://\(host)")!,
            protocolClasses: [DeferredMockURLProtocol.self]
        ) { request in
            XCTFail("Synchronous handler should not receive \(request.url?.path ?? "nil")")
            throw URLError(.badURL)
        }
        let loadTask = Task { @MainActor in
            await viewModel.loadMessages()
        }
        await fulfillment(of: [outerSessionRequestStarted], timeout: 10)
        let retryTask = Task { @MainActor in
            await viewModel.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "retry")))
        }
        await fulfillment(of: [retryRequestStarted], timeout: 10)

        requests.request(at: 1).complete(withJSON: """
        {
          "ok": true,
          "last_user_text": "Try again",
          "removed_count": 2
        }
        """)
        await fulfillment(of: [retrySessionRequestStarted], timeout: 10)
        requests.request(at: 2).complete(withJSON: """
        {
          "session": {
            "session_id": "session-abc",
            "messages": [
              {"role": "user", "content": "Earlier message", "timestamp": 1, "message_id": "u-1"}
            ]
          }
        }
        """)
        await fulfillment(of: [chatStartRequestStarted], timeout: 10)

        requests.request(at: 0).complete(withJSON: """
        {
          "session": {
            "session_id": "session-abc",
            "messages": [
              {"role": "user", "content": "Earlier message", "timestamp": 1, "message_id": "u-1"},
              {"role": "assistant", "content": "Old answer", "timestamp": 2, "message_id": "a-1"}
            ]
          }
        }
        """)
        try await waitUntil { !viewModel.isLoading }
        requests.request(at: 3).complete(withJSON: """
        {
          "session_id": "session-abc",
          "stream_id": "stream-retry"
        }
        """)
        let retryResult = try await retryTask.value
        await loadTask.value

        XCTAssertEqual(retryResult, .executed(message: nil))
        XCTAssertEqual(viewModel.messages.compactMap(\.content), ["Earlier message", "Try again"])
        XCTAssertEqual(viewModel.activeStreamID, "stream-retry")
    }

    @MainActor
    func testAcceptedSteerRendersActualMessageInsideRunningTurnAndSettlesOnDone() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse(
                    #"{"session_id":"session-abc","stream_id":"stream-123"}"#,
                    for: request
                )
            case "/api/chat/steer":
                return apiTestJSONResponse(
                    #"{"accepted":true,"stream_id":"stream-123"}"#,
                    for: request
                )
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStart = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(didStart)
        streamClient.emit(.token("Before hint. "))

        let result = await viewModel.executeSlashCommand(
            try XCTUnwrap(SlashCommandCatalog.command(named: "steer")),
            args: "Use the focused test"
        )

        XCTAssertEqual(result, .executed(message: nil))
        XCTAssertEqual(viewModel.messages.map(\.role), ["user", "assistant", "user"])
        XCTAssertEqual(
            viewModel.messages.map(\.content),
            ["Initial request", "Before hint. ", "Use the focused test"]
        )
        XCTAssertEqual(viewModel.messages.last?.name, "_talaria_steer_waiting")
        XCTAssertNil(viewModel.currentNotice)

        streamClient.emit(.token("After hint."))
        XCTAssertEqual(viewModel.messages.map(\.role), ["user", "assistant", "user", "assistant"])
        XCTAssertEqual(
            viewModel.messages.map(\.content),
            ["Initial request", "Before hint. ", "Use the focused test", "After hint."]
        )

        let steerID = try XCTUnwrap(viewModel.messages[2].messageId)
        streamClient.emit(.steerConsumed(SteeringStreamEvent(steerId: steerID, text: "Use the focused test")))
        let completedSession = try makeSessionDetail(
            """
            {
              "session_id": "session-abc",
              "messages": [
                {"role":"user","content":"Initial request","message_id":"user-1","_turn_id":"stream-123"},
                {"role":"user","content":"Use the focused test","_turn_id":"stream-123","_steer":{"steer_id":"\(steerID)","submitted_at":3,"consumed_at":4,"phase_duration":4}},
                {
                  "role":"assistant","content":"Before hint. After hint.","message_id":"assistant-final","_turn_id":"stream-123",
                  "_turn_duration":10,
                  "_anchor_activity_scene": {
                    "version":"activity_scene_v1",
                    "final_answer":"After hint.",
                    "turn_duration":10,
                    "final_phase_duration":6,
                    "activity_rows":[
                      {"row_id":"prose-1","order_index":0,"role":"prose","created_at":1,"text":"Before hint. "},
                      {"row_id":"steering:\(steerID)","order_index":1,"role":"steering","created_at":4,"text":"Use the focused test","steering":{"steer_id":"\(steerID)","consumed":true,"submitted_at":3,"consumed_at":4,"phase_duration":4}}
                    ]
                  }
                }
              ]
            }
            """
        )
        streamClient.emit(.done(DoneStreamEvent(
            usage: ContextWindowSnapshot(
                contextUsedTokens: nil,
                contextWindowTokens: nil,
                contextUsagePercent: nil,
                thresholdTokens: nil,
                inputTokens: nil,
                outputTokens: nil,
                estimatedCost: nil,
                durationSeconds: 10
            ),
            session: completedSession
        )))

        // The server's persisted steer replaces the local hint; the turn renders from its scene.
        XCTAssertFalse(viewModel.messages.contains(where: \.isLocalSteeringHint))
        XCTAssertEqual(viewModel.messages.map(\.role), ["user", "user", "assistant"])
        XCTAssertNotNil(viewModel.messages[1].steer)
        XCTAssertNil(viewModel.actionContext(for: viewModel.messages[1], visibleIndex: 1))
        let assistant = try XCTUnwrap(viewModel.messages.last)
        let timeline = try XCTUnwrap(AssistantActivityTimeline.authoritativeScene(message: assistant))
        let turn = try XCTUnwrap(CompletedAssistantTurn(rows: timeline.rows))
        XCTAssertEqual(turn.phases.compactMap { $0.steeringAfter?.text }, ["Use the focused test"])
        XCTAssertEqual(
            turn.phaseDurations(totalDuration: 10, finalPhaseDuration: assistant.activityScene?.finalPhaseDuration)
                .compactMap { $0 },
            [4, 6]
        )
        XCTAssertFalse(viewModel.messages.contains { $0.content == "Steering hint delivered." })
    }

    @MainActor
    func testSettledSilentBackgroundReplyStaysHidden() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse(#"{"session_id":"session-abc","stream_id":"stream-bg"}"#, for: request)
            default:
                return apiTestJSONResponse(#"{}"#, for: request)
            }
        }
        let didStart = await viewModel.sendMessage("Start the job")
        XCTAssertTrue(didStart)
        let settled = try makeSessionDetail(
            #"{"session_id":"session-abc","messages":[{"role":"user","content":"Start the job","_turn_id":"stream-bg"},{"role":"assistant","content":"Started.","_turn_id":"stream-bg"},{"role":"user","content":"[IMPORTANT: Background process proc_1 completed (exit_code=0).]","_turn_id":"wake","_source":"process_wakeup","_background_update":{"lines":[{"kind":"command","status":"completed","label":"make","exit_code":0}]}},{"role":"assistant","content":"[SILENT]","_turn_id":"wake","_background_reply":true,"_background_silent":true,"_display_truncated":true,"_display_excerpt":"[SIL","_anchor_activity_scene":{"version":"activity_scene_v1","final_answer":"[SILENT]","turn_duration":7,"activity_rows":[]}}]}"#
        )
        streamClient.emit(.reasoning(ReasoningStreamEvent(text: "Nothing here needs the user.")))
        streamClient.emit(.done(DoneStreamEvent(
            usage: ContextWindowSnapshot(contextUsedTokens: nil, contextWindowTokens: nil, contextUsagePercent: nil, thresholdTokens: nil, inputTokens: nil, outputTokens: nil, estimatedCost: nil, durationSeconds: 7),
            session: settled
        )))

        // TAL-460: the settled turn's metrics never strip the server's display fields, so a silent reply stays hidden.
        let reply = try XCTUnwrap(viewModel.messages.last)
        XCTAssertEqual(reply.content, "[SILENT]")
        XCTAssertTrue(reply.backgroundSilent)
        XCTAssertEqual(reply.displayExcerpt, "[SIL")
        XCTAssertFalse(viewModel.displayedTranscriptMessages.contains { $0.message.content == "[SILENT]" || $0.assistantSegments.contains { $0.message.content == "[SILENT]" } })
    }

    @MainActor
    func testSteerDuringBackgroundTurnFollowsTheUsersOwnTurn() async throws {
        let streamClient = SpySSEStreamingClient()
        var sessionReads = 0
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse(#"{"session_id":"session-abc","stream_id":"stream-bg"}"#, for: request)
            case "/api/chat/steer":
                return apiTestJSONResponse(
                    #"{"accepted":true,"stream_id":"stream-user","started_turn":{"stream_id":"stream-user","session_id":"session-abc","turn_id":"stream-user"}}"#,
                    for: request
                )
            case "/api/session":
                sessionReads += 1
                return apiTestJSONResponse(
                    #"{"session":{"session_id":"session-abc","active_stream_id":"stream-user","is_streaming":true,"active_turn_origin":"user","pending_started_at":5,"messages":[{"role":"user","content":"[IMPORTANT: Background process proc_1 completed (exit_code=0).]","message_id":"wake","_turn_id":"stream-bg","_background_update":{"kind":"process","attention":false,"count":1,"summary":"s","lines":[{"kind":"command","status":"completed","label":"make","exit_code":0}]}},{"role":"user","content":"What about my question?","message_id":"mine","_turn_id":"stream-user"}]}}"#,
                    for: request
                )
            default:
                return apiTestJSONResponse(#"{}"#, for: request)
            }
        }

        let didStart = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(didStart)
        let result = await viewModel.executeSlashCommand(
            try XCTUnwrap(SlashCommandCatalog.command(named: "steer")),
            args: "What about my question?"
        )

        // TAL-460: the server started the user's own turn; the view model follows it instead of waiting on a steer.
        XCTAssertEqual(result, .executed(message: nil))
        XCTAssertEqual(viewModel.activeStreamID, "stream-user")
        XCTAssertGreaterThan(sessionReads, 0)
        XCTAssertFalse(viewModel.messages.contains(where: \.isLocalSteeringHint))
        XCTAssertEqual(viewModel.messages.last?.content, "What about my question?")
        XCTAssertEqual(viewModel.messages.first?.backgroundUpdate?.lines, [BackgroundLine(kind: .command, status: .completed, label: "make", exitCode: 0)])
        XCTAssertFalse(viewModel.isBackgroundTurnActive)
        XCTAssertEqual(streamClient.startedURLs.last?.query?.contains("stream-user"), true)
    }

    @MainActor
    func testCompletedSteeringHintSurvivesAuthoritativeActivitySceneReload() async throws {
        let streamClient = SpySSEStreamingClient()
        let modelContext = try makeContext()
        let completedSessionJSON = """
        {
          "session_id": "session-abc",
          "messages": [
            {"role":"user","content":"Initial request","message_id":"user-1"},
            {
              "role":"assistant",
              "content":"Before hint. Final answer.",
              "message_id":"assistant-final",
              "_turn_duration":10,
              "_anchor_activity_scene": {
                "version":"activity_scene_v1",
                "final_answer":"Final answer.",
                "turn_duration":10,
                "activity_rows":[
                  {"row_id":"prose-1","order_index":0,"role":"prose","created_at":1,"text":"Before hint. "},
                  {"row_id":"tool:call-1","order_index":1,"role":"tool","created_at":2,"tool":{"id":"call-1","name":"read_file","args":null,"preview":null,"result":null,"done":true,"is_error":false,"duration":null,"cost_usd":null}},
                  {"row_id":"steering:local-steer-authoritative","order_index":2,"role":"steering","created_at":4,"text":"Keep this visible","steering":{"steer_id":"local-steer-authoritative","consumed":true,"submitted_at":3,"consumed_at":4}},
                  {"row_id":"tool:call-2","order_index":3,"role":"tool","created_at":7,"tool":{"id":"call-2","name":"terminal","args":null,"preview":null,"result":null,"done":true,"is_error":false,"duration":null,"cost_usd":null}}
                ]
              }
            }
          ]
        }
        """
        let completedSession = try makeSessionDetail(completedSessionJSON)
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse(
                    #"{"session_id":"session-abc","stream_id":"stream-123"}"#,
                    for: request
                )
            case "/api/chat/steer":
                return apiTestJSONResponse(
                    #"{"accepted":true,"stream_id":"stream-123"}"#,
                    for: request
                )
            case "/api/session":
                return apiTestJSONResponse("{\"session\":\(completedSessionJSON)}", for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStart = await viewModel.sendMessage("Initial request", modelContext: modelContext)
        XCTAssertTrue(didStart)
        streamClient.emit(.token("Before hint. "))
        _ = await viewModel.submitStreamingMessage("Keep this visible", behavior: .steer)
        let steerID = try XCTUnwrap(viewModel.messages.last(where: \.isLocalSteeringHint)?.messageId)
        streamClient.emit(.steerConsumed(SteeringStreamEvent(steerId: steerID, text: "Keep this visible")))
        streamClient.emit(.token("Final answer."))
        streamClient.emit(.done(DoneStreamEvent(session: completedSession)))
        streamClient.emit(.streamEnd)
        viewModel.cacheCompletedResponse(modelContext: modelContext)

        await viewModel.loadMessages(modelContext: modelContext)

        XCTAssertFalse(viewModel.messages.contains(where: \.isLocalSteeringHint))
        let assistant = try XCTUnwrap(viewModel.messages.last(where: { $0.role == "assistant" }))
        let timeline = try XCTUnwrap(AssistantActivityTimeline.authoritativeScene(message: assistant))
        let turn = try XCTUnwrap(CompletedAssistantTurn(rows: timeline.rows))
        XCTAssertTrue(turn.hasSteering)
        XCTAssertEqual(turn.phases.compactMap { $0.steeringAfter?.text }, ["Keep this visible"])
        XCTAssertEqual(turn.phaseDurations(totalDuration: assistant.turnDuration).compactMap { $0 }, [3, 7])
    }

    @MainActor
    func testCompletionDropsTheLocalHintWhenTheSceneSaysTheTurnTookASteer() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse(#"{"session_id":"session-abc","stream_id":"stream-123"}"#, for: request)
            case "/api/chat/steer":
                return apiTestJSONResponse(#"{"accepted":true,"stream_id":"stream-123"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }
        _ = await viewModel.sendMessage("Initial request")
        streamClient.emit(.token("Working. "))
        _ = await viewModel.submitStreamingMessage("Keep this once", behavior: .steer)
        XCTAssertTrue(viewModel.messages.contains(where: \.isLocalSteeringHint))

        // A long turn: the persisted steer row is outside the terminal window, and `done` precedes `steer_consumed`.
        let completedSession = try makeSessionDetail(
            """
            {
              "session_id": "session-abc",
              "messages": [
                {"role":"assistant","content":"Final.","message_id":"assistant-final","_turn_id":"stream-123",
                 "_anchor_activity_scene":{"version":"activity_scene_v1","final_answer":"Final.","activity_rows_offset":90,"has_consumed_steering":true,"activity_rows":[]}}
              ]
            }
            """
        )
        streamClient.emit(.done(DoneStreamEvent(session: completedSession)))

        XCTAssertFalse(viewModel.messages.contains(where: \.isLocalSteeringHint))
    }

    @MainActor
    func testErrorFrameSessionReplacesTheLiveTurnWithTheServerScene() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse(#"{"session_id":"session-abc","stream_id":"stream-123"}"#, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }
        _ = await viewModel.sendMessage("Initial request")
        streamClient.emit(.token("Partial work. "))

        let settled = try makeSessionDetail(
            """
            {
              "session_id": "session-abc",
              "messages": [
                {"role":"user","content":"Initial request","message_id":"user-1","_turn_id":"stream-123"},
                {"role":"assistant","content":"**Error:** boom","message_id":"assistant-error","_error":true,"_turn_id":"stream-123",
                 "_anchor_activity_scene":{"version":"activity_scene_v1","final_answer":"**Error:** boom","terminal_state":"error","expanded_by_default":true,"activity_rows":[{"row_id":"p","order_index":0,"role":"prose","text":"Partial work. "}]}}
              ]
            }
            """
        )
        streamClient.emit(.settledSession(settled))
        streamClient.emit(.error("boom"))

        let assistant = try XCTUnwrap(viewModel.messages.last(where: { $0.role == "assistant" }))
        XCTAssertEqual(assistant.messageId, "assistant-error")
        XCTAssertEqual(assistant.activityScene?.terminalState, "error")
        XCTAssertEqual(assistant.activityScene?.expandedByDefault, true)
    }

    @MainActor
    func testComposerSteerShowsSendingStateBeforeServerAccepts() async throws {
        let streamClient = SpySSEStreamingClient()
        let steerRequests = LockedCounter()
        let releaseSteer = DispatchSemaphore(value: 0)
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse(
                    #"{"session_id":"session-abc","stream_id":"stream-123"}"#,
                    for: request
                )
            case "/api/chat/steer":
                _ = steerRequests.increment()
                releaseSteer.wait()
                return apiTestJSONResponse(
                    #"{"accepted":true,"stream_id":"stream-123"}"#,
                    for: request
                )
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStart = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(didStart)
        let submission = Task {
            await viewModel.submitStreamingMessage("Show the actual hint", behavior: .steer)
        }
        try await waitUntil { steerRequests.count == 1 }

        XCTAssertEqual(viewModel.messages.last?.content, "Show the actual hint")
        XCTAssertEqual(viewModel.messages.last?.steeringHintState, .sending)

        releaseSteer.signal()
        let result = await submission.value
        XCTAssertEqual(result, .executed(message: nil))
        XCTAssertEqual(viewModel.messages.last?.steeringHintState, .waiting)
    }

    @MainActor
    func testRepeatedComposerSteersStayOrderedAndSettleTogether() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse(
                    #"{"session_id":"session-abc","stream_id":"stream-123"}"#,
                    for: request
                )
            case "/api/chat/steer":
                return apiTestJSONResponse(
                    #"{"accepted":true,"stream_id":"stream-123"}"#,
                    for: request
                )
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStart = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(didStart)
        streamClient.emit(.token("First. "))
        let firstSteer = await viewModel.submitStreamingMessage("Use tests", behavior: .steer)
        XCTAssertEqual(firstSteer, .executed(message: nil))
        let firstSteerID = try XCTUnwrap(viewModel.messages.last(where: \.isLocalSteeringHint)?.messageId)
        streamClient.emit(.steerConsumed(SteeringStreamEvent(
            steerId: firstSteerID,
            text: "Use tests"
        )))
        streamClient.emit(.token("Second. "))
        let secondSteer = await viewModel.submitStreamingMessage("Keep it focused", behavior: .steer)
        XCTAssertEqual(secondSteer, .executed(message: nil))
        let secondSteerID = try XCTUnwrap(viewModel.messages.last(where: {
            $0.isLocalSteeringHint && $0.messageId != firstSteerID
        })?.messageId)
        streamClient.emit(.token("Third."))

        XCTAssertEqual(
            viewModel.messages.compactMap { $0.isLocalSteeringHint ? $0.content : nil },
            ["Use tests", "Keep it focused"]
        )
        XCTAssertEqual(
            viewModel.messages.filter(\.isLocalSteeringHint).map(\.steeringHintState),
            [.consumed, .waiting]
        )

        streamClient.emit(.steerConsumed(SteeringStreamEvent(
            steerId: secondSteerID,
            text: "Keep it focused"
        )))

        streamClient.emit(.done(DoneStreamEvent(session: nil)))
        XCTAssertEqual(
            viewModel.messages.filter(\.isLocalSteeringHint).map(\.steeringHintState),
            [.consumed, .consumed]
        )
    }

    @MainActor
    func testSteerTheServerSendsOnIsNeverQueuedAgain() async throws {
        let streamClient = SpySSEStreamingClient()
        var chatStartCount = 0
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                chatStartCount += 1
                return apiTestJSONResponse(
                    """
                    {"session_id":"session-abc","stream_id":"stream-\(chatStartCount)"}
                    """,
                    for: request
                )
            case "/api/chat/steer":
                return apiTestJSONResponse(
                    #"{"accepted":true,"stream_id":"stream-1"}"#,
                    for: request
                )
            default:
                return apiTestJSONResponse(#"{}"#, for: request)
            }
        }

        let didStart = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(didStart)
        _ = await viewModel.submitStreamingMessage("Run the focused test", behavior: .steer)
        let steerID = try XCTUnwrap(viewModel.messages.last(where: \.isLocalSteeringHint)?.messageId)
        // TAL-424/426: the turn ended without taking it; the server withdraws it and sends it as its own next turn.
        streamClient.emit(.steerWithdrawn(SteerWithdrawnEvent(steerId: steerID, reason: .followup, text: "Run the focused test")))

        XCTAssertFalse(viewModel.messages.contains(where: \.isLocalSteeringHint))
        streamClient.emit(.streamEnd)
        try await waitUntil { viewModel.activeStreamID == nil }
        XCTAssertEqual(chatStartCount, 1)
        XCTAssertTrue(viewModel.returnedComposerTexts.isEmpty)
    }

    @MainActor
    func testCancellationRemovesUnresolvedSteeringHint() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse(
                    #"{"session_id":"session-abc","stream_id":"stream-123"}"#,
                    for: request
                )
            case "/api/chat/steer":
                return apiTestJSONResponse(
                    #"{"accepted":true,"stream_id":"stream-123"}"#,
                    for: request
                )
            case "/api/chat/cancel":
                return apiTestJSONResponse(#"{"ok":true}"#, for: request)
            case "/api/session":
                // The server settled the cancelled turn before answering the cancel.
                return apiTestJSONResponse(
                    #"{"session":{"session_id":"session-abc","messages":[{"role":"user","content":"Initial request","message_id":"user-1","_turn_id":"stream-123"},{"role":"assistant","content":"","message_id":"assistant-cancelled","_error":true,"_terminal_state":"cancelled","_turn_id":"stream-123","_anchor_activity_scene":{"version":"activity_scene_v1","final_answer":"","terminal_state":"cancelled","activity_rows":[]}}]}}"#,
                    for: request
                )
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStart = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(didStart)
        _ = await viewModel.submitStreamingMessage("Do not leave this stale", behavior: .steer)
        XCTAssertTrue(viewModel.messages.contains(where: \.isLocalSteeringHint))

        let didCancel = await viewModel.cancelActiveStream()
        XCTAssertTrue(didCancel)
        XCTAssertFalse(viewModel.messages.contains(where: \.isLocalSteeringHint))
        // The stopped live view gives way to the server's settled turn.
        XCTAssertEqual(viewModel.messages.last?.activityScene?.terminalState, "cancelled")
    }

    @MainActor
    func testRefusedSteerQueuesBehindTheRunningResponseWithoutStoppingIt() async throws {
        try await assertUnavailableSteerQueuesWithoutStopping(steerStatus: 200, steerBody: #"{"accepted":false,"fallback":"no_cached_agent"}"#)
    }

    @MainActor
    func testFailedSteerQueuesBehindTheRunningResponseWithoutStoppingIt() async throws {
        try await assertUnavailableSteerQueuesWithoutStopping(steerStatus: 500, steerBody: #"{"error":"steer_error"}"#)
    }

    // TAL-441: an unavailable steer waits for the running turn instead of stopping it.
    private func assertUnavailableSteerQueuesWithoutStopping(steerStatus: Int, steerBody: String) async throws {
        let streamClient = SpySSEStreamingClient()
        let log = UnavailableSteerLog(steerStatus: steerStatus, steerBody: steerBody)
        let viewModel = try makeUnavailableSteerViewModel(streamClient: streamClient, log: log)

        let didStart = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(didStart)
        let result = await viewModel.submitStreamingMessage("Use the focused test", behavior: .steer)

        XCTAssertEqual(result, .executed(message: "Couldn't steer, so it's queued."))
        XCTAssertEqual(log.cancelRequests, 0)
        XCTAssertEqual(viewModel.activeStreamID, "stream-1")
        XCTAssertFalse(viewModel.messages.contains(where: \.isLocalSteeringHint))
        try await assertQueuedMessages(1, in: viewModel)

        streamClient.emit(.done(DoneStreamEvent(session: nil)))
        streamClient.emit(.streamEnd)
        try await waitUntil { log.startedTexts.count == 2 }
        XCTAssertEqual(log.startedTexts, ["Initial request", "Use the focused test"])
        XCTAssertEqual(log.cancelRequests, 0)
    }

    @MainActor
    func testFailedSteerTheServerReportsLaterIsNotSentAgain() async throws {
        let streamClient = SpySSEStreamingClient()
        let log = UnavailableSteerLog(steerStatus: 500, steerBody: #"{"error":"reply lost"}"#)
        let viewModel = try makeUnavailableSteerViewModel(streamClient: streamClient, log: log)

        let didStart = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(didStart)
        _ = await viewModel.submitStreamingMessage("Use the focused test", behavior: .steer)
        try await assertQueuedMessages(1, in: viewModel)

        // The request reached the server after all: its report makes the steer the server's, not a queued send.
        let steerID = try XCTUnwrap(log.steerIDs.first)
        streamClient.emit(.steerPending(PendingSteer(steerId: steerID, text: "Use the focused test", submittedAt: 5, state: .pending, actions: .none)))
        try await assertQueuedMessages(0, in: viewModel)
        XCTAssertEqual(viewModel.messages.last(where: \.isLocalSteeringHint)?.messageId, steerID)

        streamClient.emit(.steerConsumed(SteeringStreamEvent(steerId: steerID, text: "Use the focused test")))
        streamClient.emit(.done(DoneStreamEvent(session: nil)))
        streamClient.emit(.streamEnd)
        try await waitUntil { viewModel.activeStreamID == nil }
        // The stream's end decides the drain in the same main-actor turn, so a drain would already hold the queue.
        XCTAssertFalse(viewModel.isSendingQueuedMessageForTesting, "Nothing drains the server's steer")
        XCTAssertEqual(log.startedTexts, ["Initial request"])
    }

    @MainActor
    func testFailedSteerTheServerReportedDuringTheRequestIsKept() async throws {
        let streamClient = SpySSEStreamingClient()
        let log = UnavailableSteerLog(steerStatus: 500, steerBody: #"{"error":"reply lost"}"#)
        log.releaseSteer = DispatchSemaphore(value: 0)
        let viewModel = try makeUnavailableSteerViewModel(streamClient: streamClient, log: log)

        let didStart = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(didStart)
        let submission = Task { await viewModel.submitStreamingMessage("Use the focused test", behavior: .steer) }
        try await waitUntil { !log.steerIDs.isEmpty }
        let steerID = try XCTUnwrap(log.steerIDs.first)
        streamClient.emit(.steerConsumed(SteeringStreamEvent(steerId: steerID, text: "Use the focused test")))
        log.releaseSteer?.signal()

        let result = await submission.value
        XCTAssertEqual(result, .executed(message: nil))
        try await assertQueuedMessages(0, in: viewModel)
        XCTAssertEqual(viewModel.messages.last(where: \.isLocalSteeringHint)?.steeringHintState, .consumed)
        XCTAssertEqual(log.cancelRequests, 0)
    }

    private final class UnavailableSteerLog: @unchecked Sendable {
        let steerStatus: Int
        let steerBody: String
        var releaseSteer: DispatchSemaphore?
        var startedTexts: [String] = []
        var steerIDs: [String] = []
        var cancelRequests = 0

        init(steerStatus: Int, steerBody: String) {
            self.steerStatus = steerStatus
            self.steerBody = steerBody
        }
    }

    private func makeUnavailableSteerViewModel(streamClient: SpySSEStreamingClient, log: UnavailableSteerLog) throws -> ChatViewModel {
        try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                log.startedTexts.append(try apiTestJSONBody(from: request)["message"] as? String ?? "")
                return apiTestJSONResponse(
                    """
                    {"session_id":"session-abc","stream_id":"stream-\(log.startedTexts.count)"}
                    """,
                    for: request
                )
            case "/api/chat/steer":
                log.steerIDs.append(try apiTestJSONBody(from: request)["steer_id"] as? String ?? "")
                log.releaseSteer?.wait()
                let response = HTTPURLResponse(
                    url: try XCTUnwrap(request.url),
                    statusCode: log.steerStatus,
                    httpVersion: nil,
                    headerFields: ["Content-Type": "application/json"]
                )!
                return (response, Data(log.steerBody.utf8))
            case "/api/chat/cancel":
                log.cancelRequests += 1
                return apiTestJSONResponse(#"{"ok":true}"#, for: request)
            default:
                return apiTestJSONResponse(#"{}"#, for: request)
            }
        }
    }

    private func assertQueuedMessages(_ count: Int, in viewModel: ChatViewModel, line: UInt = #line) async throws {
        let status = await viewModel.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "status")))
        guard case let .executed(statusText?) = status else {
            return XCTFail("Expected /status to return an executed message, got \(status).", line: line)
        }
        XCTAssertTrue(statusText.contains("Queued messages: \(count)"), statusText, line: line)
    }

    @MainActor
    func testReloadShowsEachServerPendingSteerOnceFromAnyDevice() async throws {
        final class SteerIDBox: @unchecked Sendable { var value = "" }
        let mine = SteerIDBox()
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse(
                    #"{"session_id":"session-abc","stream_id":"stream-123"}"#,
                    for: request
                )
            case "/api/chat/steer":
                return apiTestJSONResponse(
                    #"{"accepted":true,"stream_id":"stream-123"}"#,
                    for: request
                )
            case "/api/session":
                // TAL-426: the server lists the run's pending steers, this device's and one sent from Web.
                return apiTestJSONResponse(
                    """
                    {
                      "session": {
                        "session_id": "session-abc",
                        "active_stream_id": "stream-123",
                        "is_streaming": true,
                        "messages": [
                          {"role":"user","content":"Initial request","message_id":"user-1"},
                          {"role":"assistant","content":"Before hint. ","message_id":"assistant-server"}
                        ],
                        "pending_steers": [
                          {"steer_id":"\(mine.value)","text":"Keep this after reconnect","submitted_at":3,"state":"pending","actions":{"edit":true,"cancel":true,"send_now":true}},
                          {"steer_id":"steer-web-1","text":"Sent from Web","submitted_at":4,"state":"pending","actions":{"edit":true,"cancel":true,"send_now":false}}
                        ]
                      }
                    }
                    """,
                    for: request
                )
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStart = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(didStart)
        streamClient.emit(.token("Before hint. "))
        _ = await viewModel.submitStreamingMessage("Keep this after reconnect", behavior: .steer)
        mine.value = try XCTUnwrap(viewModel.messages.last(where: \.isLocalSteeringHint)?.messageId)
        viewModel.suspendStreamForNavigation()

        await viewModel.loadMessages()
        await viewModel.loadMessages()

        XCTAssertEqual(viewModel.activeStreamID, "stream-123")
        XCTAssertEqual(
            viewModel.messages.map(\.content),
            ["Initial request", "Before hint. ", "Keep this after reconnect", "Sent from Web"]
        )
        XCTAssertEqual(viewModel.messages.suffix(2).map(\.steeringHintState), [.waiting, .waiting])
    }

    @MainActor
    func testReconnectSnapshotKeepsConsumedSteerTheServerAlreadySaved() async throws {
        final class SteerIDBox: @unchecked Sendable { var value = "" }
        let steerID = SteerIDBox()
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                return apiTestJSONResponse(
                    #"{"session_id":"session-abc","stream_id":"stream-123"}"#,
                    for: request
                )
            case "/api/chat/steer":
                return apiTestJSONResponse(
                    #"{"accepted":true,"stream_id":"stream-123"}"#,
                    for: request
                )
            case "/api/session":
                // Mid-turn: the server saved the steer as it entered the stream, as a hidden row.
                return apiTestJSONResponse(
                    """
                    {
                      "session": {
                        "session_id": "session-abc",
                        "active_stream_id": "stream-123",
                        "messages": [
                          {"role":"user","content":"Initial request","message_id":"user-1","_turn_id":"stream-123"},
                          {"role":"user","content":"Keep this live","_turn_id":"stream-123","_steer":{"steer_id":"\(steerID.value)","submitted_at":3,"consumed_at":4,"phase_duration":4}},
                          {"role":"assistant","content":"Before hint. ","message_id":"assistant-server","_turn_id":"stream-123"}
                        ]
                      }
                    }
                    """,
                    for: request
                )
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStart = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(didStart)
        streamClient.emit(.token("Before hint. "))
        _ = await viewModel.submitStreamingMessage("Keep this live", behavior: .steer)
        steerID.value = try XCTUnwrap(viewModel.messages.last(where: \.isLocalSteeringHint)?.messageId)
        streamClient.emit(.steerConsumed(SteeringStreamEvent(steerId: steerID.value, text: "Keep this live")))
        viewModel.suspendStreamForNavigation()

        await viewModel.loadMessages()

        // The server row stays hidden until the turn's scene arrives; the live hint keeps rendering the steer.
        XCTAssertEqual(viewModel.activeStreamID, "stream-123")
        let hints = viewModel.messages.filter(\.isLocalSteeringHint)
        XCTAssertEqual(hints.map(\.content), ["Keep this live"])
        XCTAssertEqual(hints.first?.steeringHintState, .consumed)
    }

    /// Issue #202: a queued slash message whose send fails must not be retried in a tight loop.
    /// This is the verify-first verdict test — it queues one message behind a live stream, makes
    /// every drained send fail, triggers the drain, and counts how many times the send is retried.
    /// A failure-driven retry loop shows up as more than one drained attempt; the guard makes it 1.
    @MainActor
    func testQueuedSlashMessageFailureDoesNotRetryInTightLoop() async throws {
        let streamClient = SpySSEStreamingClient()
        var startChatAttempts = 0
        // The first /api/chat/start establishes a live stream so the next slash message queues
        // behind it. Every drained send after that fails (no stream_id). The forced success at
        // attempt 7 is a safety escape hatch: it guarantees even a buggy retry loop terminates
        // (a successful send clears activeStreamID's nil guard / empties the queue), so the test
        // can never hang regardless of whether the loop exists.
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                startChatAttempts += 1
                if startChatAttempts == 1 || startChatAttempts >= 7 {
                    return apiTestJSONResponse(
                        #"{"session_id": "session-abc", "stream_id": "stream-123"}"#,
                        for: request
                    )
                }
                return apiTestJSONResponse(
                    #"{"session_id": "session-abc", "error": "server unreachable"}"#,
                    for: request
                )
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        // 1. Establish a live stream so the queued message has something to wait behind.
        let didStart = await viewModel.sendMessage("first message")
        XCTAssertTrue(didStart)
        XCTAssertNotNil(viewModel.activeStreamID)

        // 2. Queue one slash message behind the active stream.
        let queueCommand = try XCTUnwrap(SlashCommandCatalog.command(named: "queue"))
        let queued = await viewModel.executeSlashCommand(queueCommand, args: "retry-me")
        XCTAssertEqual(queued, .executed(message: nil))

        let attemptsBeforeDrain = startChatAttempts // only the establishing send so far

        // 3. Finishing the stream is the natural drain trigger. The drained send fails persistently.
        streamClient.emit(.streamEnd)
        XCTAssertNil(viewModel.activeStreamID)

        // 4. Wait for the drained send to finish. A drain that re-fires after a failed send claims the queue again in
        //    the same main-actor turn that released it, so a retry loop never shows the queue idle.
        try await waitUntil { startChatAttempts > attemptsBeforeDrain && !viewModel.isSendingQueuedMessageForTesting }

        let drainedAttempts = startChatAttempts - attemptsBeforeDrain

        // The guard makes a failed queued send attempt exactly once — no tight retry loop.
        XCTAssertEqual(
            drainedAttempts,
            1,
            "A failed queued send should be attempted exactly once, not retried in a loop. "
                + "Observed \(drainedAttempts) drained attempt(s)."
        )
        // The message remains queued for a later natural trigger instead of being dropped.
        let status = await viewModel.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "status")))
        guard case let .executed(message) = status, let statusText = message else {
            return XCTFail("Expected /status to return an executed message, got \(status).")
        }
        XCTAssertTrue(
            statusText.contains("Queued messages: 1"),
            "The failed queued message should still be queued. Status was:\n\(statusText)"
        )
    }

    @MainActor
    func testSuccessfulQueuedSendDeletesItsDurableDraftCopy() async throws {
        let streamClient = SpySSEStreamingClient()
        let attachmentStore = RecordingSendDraftAttachmentStore()
        var chatStartCount = 0
        let viewModel = try makeViewModel(
            streamClient: streamClient,
            draftAttachmentStore: attachmentStore
        ) { request in
            switch request.url?.path {
            case "/api/upload":
                return apiTestJSONResponse("""
                {
                  "filename": "notes.txt",
                  "path": "/tmp/workspace/notes.txt",
                  "size": 5,
                  "mime": "text/plain",
                  "is_image": false
                }
                """, for: request)
            case "/api/chat/start":
                chatStartCount += 1
                return apiTestJSONResponse(
                    """
                    {"session_id":"session-abc","stream_id":"stream-\(chatStartCount)"}
                    """,
                    for: request
                )
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStartFirstMessage = await viewModel.sendMessage("first message")
        XCTAssertTrue(didStartFirstMessage)
        await viewModel.attachmentCoordinator.uploadAttachment(data: Data("notes".utf8), filename: "notes.txt")
        let queueCommand = try XCTUnwrap(SlashCommandCatalog.command(named: "queue"))
        let queued = await viewModel.executeSlashCommand(queueCommand, args: "queued message")
        XCTAssertEqual(queued, .executed(message: nil))

        streamClient.emit(.streamEnd)
        try await waitUntil { chatStartCount == 2 }
        let deletedNames = await attachmentStore.deletedNames()

        XCTAssertEqual(deletedNames, ["saved-1-notes.txt"])
    }

    /// Lets a `Task { @MainActor … }` enqueued by a delegate callback run to completion
    /// before assertions. Same-actor tasks run FIFO, so awaiting a task enqueued *after*
    /// the callback's drains it; the leading yields add slack.

    @MainActor
    func testQueuedSlashMessageDrainsAfterAFailedVoiceNoteReleasesThePipeline() async throws {
        let streamClient = SpySSEStreamingClient()
        // Hold transcription open so the voice note still owns the send pipeline
        // when the active stream ends and fires the drain trigger.
        let transcribeGate = DispatchSemaphore(value: 0)
        defer { transcribeGate.signal() }
        var chatStartCount = 0

        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                chatStartCount += 1
                return apiTestJSONResponse(
                    """
                    {"session_id":"session-abc","stream_id":"stream-\(chatStartCount)"}
                    """,
                    for: request
                )
            case "/api/transcribe":
                transcribeGate.wait()
                return apiTestJSONResponse(
                    #"{"ok": false, "error": "transcription unavailable"}"#,
                    for: request
                )
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStart = await viewModel.sendMessage("first message")
        XCTAssertTrue(didStart)
        XCTAssertEqual(chatStartCount, 1)

        let queueCommand = try XCTUnwrap(SlashCommandCatalog.command(named: "queue"))
        let queued = await viewModel.executeSlashCommand(queueCommand, args: "queued message")
        XCTAssertEqual(queued, .executed(message: nil))

        let voiceSend = Task { @MainActor in
            await viewModel.sendVoiceNote(audioData: Data("fake-m4a-bytes".utf8), filename: "voice-note.m4a")
        }
        try await waitUntil { viewModel.isSendingVoiceNote }

        // Stream completion is the drain trigger, but the voice note owns the send
        // pipeline, so the queued message must stay queued instead of burning its
        // single attempt on a send that `sendMessage` would reject.
        streamClient.emit(.streamEnd)
        XCTAssertNil(viewModel.activeStreamID)
        await drainMainActor()
        XCTAssertEqual(chatStartCount, 1)

        // The voice note fails without starting a stream, so releasing the pipeline
        // is the queued message's only remaining trigger.
        transcribeGate.signal()
        let didSendVoice = await voiceSend.value.didStart
        XCTAssertFalse(didSendVoice)

        try await waitUntil { chatStartCount == 2 }
        XCTAssertEqual(chatStartCount, 2)

        let status = await viewModel.executeSlashCommand(try XCTUnwrap(SlashCommandCatalog.command(named: "status")))
        guard case let .executed(message) = status, let statusText = message else {
            return XCTFail("Expected /status to return an executed message, got \(status).")
        }
        XCTAssertTrue(
            statusText.contains("Queued messages: 0"),
            "The queued message should have drained once the voice note released the pipeline. Status was:\n\(statusText)"
        )
    }

    /// TAL-150: the drain a failed voice note releases clears `lastError` when its send starts, so the voice
    /// note's own error must reach ChatView through its outcome. The drained send is held open while the
    /// test reads, so no actor resume order decides which error survives.
    @MainActor
    func testVoiceNoteAPIErrorSurvivesTheQueuedDrainItReleases() async throws {
        let streamClient = SpySSEStreamingClient()
        let transcribeGate = DispatchSemaphore(value: 0)
        let drainedStartGate = DispatchSemaphore(value: 0)
        defer {
            transcribeGate.signal()
            drainedStartGate.signal()
        }
        var chatStartCount = 0

        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                chatStartCount += 1
                switch chatStartCount {
                case 1:
                    return apiTestJSONResponse(#"{"session_id":"session-abc","stream_id":"stream-1"}"#, for: request)
                case 2:
                    return apiTestJSONResponse(#"{"error":"expired"}"#, statusCode: 401, for: request)
                default:
                    drainedStartGate.wait()
                    return apiTestJSONResponse(#"{"session_id":"session-abc","stream_id":"stream-3"}"#, for: request)
                }
            case "/api/transcribe":
                transcribeGate.wait()
                return apiTestJSONResponse(#"{"ok": true, "transcript": "voice words"}"#, for: request)
            case "/api/upload":
                return apiTestJSONResponse("""
                {"filename":"voice-note.m4a","path":"/tmp/workspace/voice-note.m4a","size":14,"mime":"audio/m4a","is_image":false}
                """, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStart = await viewModel.sendMessage("first message")
        XCTAssertTrue(didStart)
        let queueCommand = try XCTUnwrap(SlashCommandCatalog.command(named: "queue"))
        let queued = await viewModel.executeSlashCommand(queueCommand, args: "queued message")
        XCTAssertEqual(queued, .executed(message: nil))

        let voiceSend = Task { @MainActor in
            await viewModel.sendVoiceNote(audioData: Data("fake-m4a-bytes".utf8), filename: "voice-note.m4a")
        }
        try await waitUntil { viewModel.isSendingVoiceNote }
        streamClient.emit(.streamEnd)
        transcribeGate.signal()

        let outcome = await voiceSend.value
        // The drained send is in flight and has already reset the shared error.
        try await waitUntil { chatStartCount == 3 && viewModel.isStartingChat }
        XCTAssertNil(viewModel.lastError)

        XCTAssertFalse(outcome.didStart)
        guard case APIError.unauthorized? = outcome.error else {
            return XCTFail("Expected the voice note's unauthorized error, got \(String(describing: outcome.error)).")
        }
    }

    /// TAL-150: a queued send fails with no caller waiting on it, so its error is published for ChatView's
    /// auth handling while the message stays queued for the next natural trigger (issue #202).
    @MainActor
    func testFailedQueuedSendPublishesItsAPIErrorAndStaysQueued() async throws {
        let streamClient = SpySSEStreamingClient()
        var chatStartCount = 0
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/chat/start":
                chatStartCount += 1
                if chatStartCount == 1 {
                    return apiTestJSONResponse(#"{"session_id":"session-abc","stream_id":"stream-1"}"#, for: request)
                }
                return apiTestJSONResponse(#"{"error":"expired"}"#, statusCode: 401, for: request)
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }

        let didStart = await viewModel.sendMessage("first message")
        XCTAssertTrue(didStart)
        let queueCommand = try XCTUnwrap(SlashCommandCatalog.command(named: "queue"))
        let queued = await viewModel.executeSlashCommand(queueCommand, args: "queued message")
        XCTAssertEqual(queued, .executed(message: nil))
        XCTAssertNil(viewModel.queuedSendFailure)

        streamClient.emit(.streamEnd)
        try await waitUntil { chatStartCount == 2 && !viewModel.isStartingChat }
        await drainMainActor()

        guard case APIError.unauthorized? = viewModel.queuedSendFailure?.error else {
            return XCTFail("Expected the queued send's unauthorized error, got \(String(describing: viewModel.queuedSendFailure)).")
        }
        XCTAssertEqual(chatStartCount, 2)
        XCTAssertEqual(viewModel.queuedMessagePreviews.map(\.text), ["queued message"])
    }
}

/// Long completed turns arrive as a tail preview; the app pages the omitted rows like Web's history control.
extension ChatViewModelSendTests {
    @MainActor
    func testLoadEarlierSceneRowsPagesTheOmittedRowsOldestFirst() async throws {
        var requests: [URLComponents] = []
        let viewModel = try makeViewModel { request in
            let components = try XCTUnwrap(URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false))
            requests.append(components)
            XCTAssertEqual(components.path, "/api/session/anchor-scene")
            let before = components.queryItems?.first { $0.name == "before" }?.value
            // Two short pages, as a server with a small page size would send them (row kinds alternate as in a real turn).
            let body = before == "3"
                ? #"{"scene_ref":"ref","start":1,"end":3,"total":5,"complete":false,"rows":[{"row_id":"r1","order_index":1,"role":"prose","text":"Second"},{"row_id":"r2","order_index":2,"role":"reasoning","text":"Third"}]}"#
                : #"{"scene_ref":"ref","start":0,"end":1,"total":5,"complete":true,"rows":[{"row_id":"r0","order_index":0,"role":"reasoning","text":"First"},"malformed"]}"#
            return apiTestJSONResponse(body, for: request)
        }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let message = try decoder.decode(ChatMessage.self, from: Data(#"""
        {"role":"assistant","content":"Done.","message_id":"assistant-long","_turn_id":"run-1","_anchor_activity_scene":{"version":"activity_scene_v1","final_answer":"Done.","activity_rows_offset":3,"activity_scene_ref":"ref","activity_rows":[{"row_id":"r3","order_index":3,"role":"prose","text":"Fourth"},{"row_id":"r4","order_index":4,"role":"reasoning","text":"Fifth"}]}}
        """#.utf8))
        let transcriptMessage = TranscriptMessage(
            loadedIndex: 7,
            renderID: "transcript:7",
            anchorID: "assistant-long",
            message: message,
            assistantSegments: [TranscriptAssistantSegment(anchorID: "assistant-long", message: message)]
        )

        await viewModel.loadEarlierSceneRows(for: transcriptMessage)

        let earlier = viewModel.earlierSceneRows(for: transcriptMessage)
        XCTAssertEqual(earlier.map(\.rowID), ["r0", "r1", "r2"])
        XCTAssertEqual(requests.map { $0.queryItems?.first { $0.name == "before" }?.value }, ["3", "1"])
        XCTAssertEqual(requests.first?.queryItems?.first { $0.name == "message_ref" }?.value, "ref")
        XCTAssertEqual(requests.first?.queryItems?.first { $0.name == "session_id" }?.value, "session-abc")
        let timeline = try XCTUnwrap(AssistantActivityTimeline.authoritativeScene(message: message, earlierRows: earlier))
        XCTAssertEqual(timeline.rows.compactMap(\.text), ["First", "Second", "Third", "Fourth", "Fifth", "Done."])

        // A loaded turn is not fetched again.
        await viewModel.loadEarlierSceneRows(for: transcriptMessage)
        XCTAssertEqual(requests.count, 2)

        // A regenerated reply at the same position is a new server turn: it never shows the previous turn's rows.
        let regenerated = try decoder.decode(ChatMessage.self, from: Data(#"""
        {"role":"assistant","content":"Redone.","_turn_id":"run-2","_anchor_activity_scene":{"version":"activity_scene_v1","final_answer":"Redone.","activity_rows_offset":3,"activity_rows":[]}}
        """#.utf8))
        let regeneratedMessage = TranscriptMessage(
            loadedIndex: 7,
            renderID: "transcript:7",
            anchorID: "assistant-long",
            message: regenerated,
            assistantSegments: [TranscriptAssistantSegment(anchorID: "assistant-long", message: regenerated)]
        )
        XCTAssertTrue(viewModel.earlierSceneRows(for: regeneratedMessage).isEmpty)
    }

    /// TAL-1975: the earlier-steps control owns its read's state per turn; a failure stays on that control, never the chat.
    @MainActor
    func testEarlierSceneRowsLoadStateIsPerTurnAndAFailureStaysOnTheControl() async throws {
        let requests = DeferredRequests()
        let server = URL(string: "https://earlier-steps-state.test")!
        DeferredMockURLProtocol.setOnRequest({ request in _ = requests.append(request) }, forHost: server.host!)
        defer { DeferredMockURLProtocol.setOnRequest(nil, forHost: server.host!) }
        let viewModel = try makeViewModel(server: server, protocolClasses: [DeferredMockURLProtocol.self]) { _ in throw URLError(.badURL) }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        func turn(_ id: String, at index: Int) throws -> TranscriptMessage {
            let message = try decoder.decode(ChatMessage.self, from: Data(#"""
            {"role":"assistant","content":"Done.","message_id":"\#(id)","_turn_id":"\#(id)","_anchor_activity_scene":{"version":"activity_scene_v1","final_answer":"Done.","activity_rows_offset":1,"activity_scene_ref":"\#(id)","activity_rows":[]}}
            """#.utf8))
            return TranscriptMessage(loadedIndex: index, renderID: "transcript:\(index)", anchorID: id, message: message,
                                     assistantSegments: [TranscriptAssistantSegment(anchorID: id, message: message)])
        }
        let failing = try turn("run-1", at: 1)
        let other = try turn("run-2", at: 3)

        let first = Task { await viewModel.loadEarlierSceneRows(for: failing) }
        try await waitUntil { requests.count == 1 }
        XCTAssertEqual(viewModel.earlierSceneRowsLoadState(for: failing), .loading)
        // Returns without a read: a second request would hold this call on its deferred answer.
        await viewModel.loadEarlierSceneRows(for: failing)
        XCTAssertEqual(requests.count, 1)
        requests.request(at: 0).complete(withJSON: #"{"error":"Synthetic page failure"}"#, statusCode: 500)
        await first.value
        XCTAssertEqual(viewModel.earlierSceneRowsLoadState(for: failing), .failed)
        XCTAssertNil(viewModel.errorMessage, "The failure must stay on the control, not the chat-wide error")
        XCTAssertEqual(viewModel.earlierSceneRowsLoadState(for: other), .idle)

        let retry = Task { await viewModel.loadEarlierSceneRows(for: failing) }
        try await waitUntil { requests.count == 2 }
        XCTAssertEqual(viewModel.earlierSceneRowsLoadState(for: failing), .loading)
        requests.request(at: 1).complete(withJSON: #"{"scene_ref":"run-1","start":0,"end":1,"total":1,"complete":true,"rows":[{"row_id":"r0","order_index":0,"role":"prose","text":"First"}]}"#)
        await retry.value
        XCTAssertEqual(viewModel.earlierSceneRowsLoadState(for: failing), .idle)
        XCTAssertEqual(viewModel.earlierSceneRows(for: failing).map(\.rowID), ["r0"])
    }
}

/// TAL-331: a limited response clips a long tool result and flags its scene row; the app fetches the whole result on request.
extension ChatViewModelSendTests {
    @MainActor
    func testClippedSceneToolRowFetchesItsFullResult() async throws {
        let full = String(repeating: "x", count: 6000)
        var requests: [URLComponents] = []
        let viewModel = try makeViewModel { request in
            let components = try XCTUnwrap(URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false))
            requests.append(components)
            XCTAssertEqual(components.path, "/api/session/tool-result")
            let id = components.queryItems?.first { $0.name == "tool_call_id" }?.value
            return id == "big"
                ? apiTestJSONResponse(#"{"tool_call_id":"big","result":"{}","result_view":{"stdout":"\#(full)","exit_code":0},"raw_result":"\#(full)"}"#, for: request)
                : apiTestJSONResponse(#"{"error":"Tool result not found"}"#, statusCode: 404, for: request)
        }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let message = try decoder.decode(ChatMessage.self, from: Data(#"""
        {"role":"assistant","content":"Done.","message_id":"assistant-1","_turn_id":"run-1","_anchor_activity_scene":{"version":"activity_scene_v1","final_answer":"Done.","activity_rows":[
          {"row_id":"tool:big","order_index":0,"role":"tool","tool":{"id":"big","name":"read_file","preview":null,"result":"clipped","done":true,"is_error":false,"duration":null,"cost_usd":null,"result_truncated":true,"result_chars":6000}},
          {"row_id":"tool:small","order_index":1,"role":"tool","tool":{"id":"small","name":"read_file","preview":null,"result":"short","raw_args":"{}","raw_result":"short","done":true,"is_error":false,"duration":null,"cost_usd":null}}
        ]}}
        """#.utf8))
        let timeline = try XCTUnwrap(AssistantActivityTimeline.authoritativeScene(message: message))
        XCTAssertEqual(timeline.toolCalls.map(\.id), ["big", "small"])
        XCTAssertEqual(timeline.toolCalls.map(\.resultTruncated), [true, false])
        // TAL-2338: a scene row's raw view, as the server sent it.
        XCTAssertEqual(timeline.toolCalls.map(\.rawResult), [nil, "short"])

        // The server's uncapped sections (TAL-315), which the card shows in place of its capped ones.
        let result = try await viewModel.fullToolResult(toolCallID: "big")
        XCTAssertEqual(result.view, ToolResultView(stdout: full, exitCode: 0))
        // TAL-2338: and its whole raw view, which the clipped row's raw view waits for.
        XCTAssertEqual(result.rawResult, full)
        XCTAssertEqual(requests.first?.queryItems?.first { $0.name == "session_id" }?.value, "session-abc")

        do {
            _ = try await viewModel.fullToolResult(toolCallID: "missing")
            XCTFail("An unknown call id must fail, not show an empty result.")
        } catch APIError.http(let statusCode, _) {
            XCTAssertEqual(statusCode, 404)
        }
    }
}
