import XCTest
@testable import TalariaKit

@MainActor
extension ChatViewModelSendTests {
    func testOwnerReactionAddsAndTogglesThroughTheExactRowRequest() async throws {
        let log = OwnerRequestLog()
        let fixture = try ReactionFixture()
        let attachment = try Self.ownerAttachmentJSON("normal")
        let before = try fixture.session(attachment: attachment, selected: false)
        let selected = try fixture.session(attachment: attachment)
        let endpoint = "/api/chat/owner-action"
        let model = try ownerViewModel(log, session: { log.bodies[endpoint]?.count == 1 ? selected : before }) { path, request in
            guard path == endpoint else { return nil }
            XCTAssertEqual(request.httpMethod, "POST")
            return apiTestJSONResponse(#"{"ok":true}"#, for: request)
        }
        await model.loadMessages()

        for expected in ["👍", nil] as [String?] {
            let intent = try reactionIntent(in: model, emoji: "👍")
            let error = await model.react(intent)
            XCTAssertNil(error)
            XCTAssertEqual(model.messages.first?.reactionView?.state.selected, expected)
        }

        let writes = try XCTUnwrap(log.bodies[endpoint])
        XCTAssertEqual(writes.count, 2)
        for write in writes {
            XCTAssertEqual(Set(write.keys), ["action", "session_id", "row_id", "emoji"])
            XCTAssertEqual(write["session_id"] as? String, "session-abc")
            XCTAssertEqual(write["row_id"] as? Int, 42)
            XCTAssertEqual(write["action"] as? String, "react")
            XCTAssertEqual(write["emoji"] as? String, "👍")
        }
    }

    func testOwnerReactionClearReconcilesAfterALostAcknowledgment() async throws {
        let log = OwnerRequestLog()
        let fixture = try ReactionFixture()
        let attachment = try Self.ownerAttachmentJSON("normal")
        let before = try fixture.session(attachment: attachment)
        let cleared = try fixture.session(attachment: attachment, selected: false)
        let endpoint = "/api/chat/owner-action"
        let model = try ownerViewModel(log, session: { log.bodies[endpoint] == nil ? before : cleared }) { path, request in
            guard path == endpoint else { return nil }
            return apiTestJSONResponse(#"{"error":"Acknowledgment lost","outcome_unknown":true}"#, statusCode: 503, for: request)
        }
        await model.loadMessages()
        let intent = try reactionIntent(in: model, emoji: nil)
        let error = await model.react(intent)

        XCTAssertNil(error, "The authoritative read confirmed the change")
        XCTAssertNil(model.messages.first?.reactionView?.state.selected)
        XCTAssertEqual(log.bodies[endpoint]?.count, 1)
        XCTAssertTrue(log.bodies[endpoint]?.first?["emoji"] is NSNull)
        XCTAssertEqual(log.sessionReads, 2)
    }

    func testOwnerReactionRereadsTheEarlierPageThatOwnsItsRow() async throws {
        let log = OwnerRequestLog()
        let fixture = try ReactionFixture()
        let attachment = try Self.ownerAttachmentJSON("normal")
        let latest = try fixture.session(attachment: attachment, rowID: 84, offset: 1)
        let earlier = try fixture.session(attachment: attachment)
        let cleared = try fixture.session(attachment: attachment, selected: false)
        let endpoint = "/api/chat/owner-action"
        let model = try ownerViewModel(log, session: { latest }) { path, request in
            if path == endpoint { return apiTestJSONResponse(#"{"ok":true}"#, for: request) }
            guard path == "/api/session", request.url?.query?.contains("msg_before=1") == true else { return nil }
            return apiTestJSONResponse(#"{"session":\#(log.bodies[endpoint] == nil ? earlier : cleared)}"#, for: request)
        }
        await model.loadMessages()
        let prepended = await model.loadOlderMessages()
        XCTAssertTrue(prepended)
        let intent = try reactionIntent(in: model, emoji: "👍")
        let error = await model.react(intent)

        XCTAssertNil(error)
        XCTAssertEqual(model.messages.compactMap { $0.reactionView?.rowId }, [42, 84])
        XCTAssertNil(model.messages.first?.reactionView?.state.selected)
        XCTAssertEqual(model.messages.last?.reactionView?.state.selected, "👍")
        XCTAssertEqual(log.bodies[endpoint]?.count, 1)
        XCTAssertEqual(log.bodies[endpoint]?.first?["row_id"] as? Int, 42)
        _ = try reactionIntent(in: model, emoji: "👍")
    }

    func testOwnerReactionRejectsAnIntentFromAnObservedOlderGeneration() async throws {
        let log = OwnerRequestLog()
        let fixture = try ReactionFixture()
        let attachment = try Self.ownerAttachmentJSON("normal")
        let before = try fixture.session(attachment: attachment)
        let newerAttachment = attachment.replacingOccurrences(of: #""execution_generation":1"#, with: #""execution_generation":2"#)
        let after = try fixture.session(attachment: newerAttachment)
        let model = try ownerViewModel(log, session: { log.sessionReads == 1 ? before : after })
        await model.loadMessages()
        let intent = try reactionIntent(in: model, emoji: "👍")
        await model.loadMessages()
        XCTAssertEqual(model.ownerAttachment?.executionGeneration, 2)
        _ = await model.react(intent)

        XCTAssertNil(log.bodies["/api/chat/owner-action"])
        XCTAssertEqual(model.messages.first?.reactionView?.state.selected, "👍")
    }

    func testOwnerReactionRejectsTheSameRowIdentityFromAnotherProfile() async throws {
        let fixture = try ReactionFixture()
        let attachment = try Self.ownerAttachmentJSON("normal")
        let work = try fixture.session(attachment: attachment, profile: "work")
        let personal = try fixture.session(attachment: attachment, profile: "personal")
        let log = OwnerRequestLog()
        let model = try ownerViewModel(log, session: { work })
        let foreign = try ownerViewModel(log, session: { personal })
        await model.loadMessages()
        let intent = try reactionIntent(in: model, emoji: "👍")
        await foreign.loadMessages()
        _ = try reactionIntent(in: foreign, emoji: "👍")
        _ = await foreign.react(intent)

        XCTAssertNil(log.bodies["/api/chat/owner-action"])
        XCTAssertEqual(foreign.messages.first?.reactionView?.state.selected, "👍")
    }

    func testOwnerReactionRejectsARowOutsideTheCurrentTranscript() async throws {
        let fixture = try ReactionFixture()
        let attachment = try Self.ownerAttachmentJSON("normal")
        let session = try fixture.session(attachment: attachment)
        let log = OwnerRequestLog()
        let model = try ownerViewModel(log, session: { session })
        await model.loadMessages()
        let owned = try XCTUnwrap(model.messages.first?.reactionView)
        let foreign = MessageReactionView(rowId: 502, state: owned.state, actions: owned.actions)
        let intent = try XCTUnwrap(model.reactionIntent(for: foreign, action: try XCTUnwrap(foreign.actions.first)))
        _ = await model.react(intent)

        XCTAssertNil(log.bodies["/api/chat/owner-action"])
        XCTAssertEqual(model.messages.first?.reactionView, owned)
    }

    func testOwnerReactionChangesReconcileThroughRepeatedInvalidation() async throws {
        let fixture = try ReactionFixture()
        let attachment = try Self.ownerAttachmentJSON("normal")
        let before = try fixture.session(attachment: attachment, activeStreamID: "owner-stream")
        let after = try fixture.session(attachment: attachment, selected: false, activeStreamID: "owner-stream")
        let log = OwnerRequestLog()
        let model = try ownerViewModel(log, session: { log.sessionReads == 1 ? before : after })
        await model.loadMessages()
        let change = SessionsChange.changed(reason: "session-updated", sessionID: "session-abc")
        await model.handleSessionsChange(change)
        let updated = try XCTUnwrap(model.messages.first?.reactionView)
        XCTAssertNil(updated.state.selected)
        await model.handleSessionsChange(change)
        XCTAssertEqual(model.messages.compactMap(\.reactionView), [updated])
        XCTAssertEqual(model.activeStreamID, "owner-stream")
        XCTAssertNil(log.bodies["/api/chat/owner-action"])
    }

    func testOwnerReactionReconnectRendersTheStatesAnUnsupportedOwnerStillReports() async throws {
        let fixture = try ReactionFixture()
        let attachment = try Self.ownerAttachmentJSON("normal")
        let before = try fixture.session(attachment: attachment)
        let offlineOwner = try fixture.session(attachment: attachment, selected: false, supported: false)
        let log = OwnerRequestLog()
        let model = try ownerViewModel(log, session: { log.sessionReads == 1 ? before : offlineOwner })
        await model.loadMessages()
        let old = try XCTUnwrap(model.messages.first?.reactionView)
        await model.handleSessionsChange(.resync)
        let unsupported = try XCTUnwrap(model.messages.first?.reactionView)
        XCTAssertEqual(unsupported.state, try XCTUnwrap(old.actions.first { $0.emoji == nil }).result)
        XCTAssertTrue(unsupported.actions.isEmpty)
        XCTAssertNil(model.reactionIntent(for: unsupported, action: try XCTUnwrap(old.actions.first)))
        XCTAssertNil(log.bodies["/api/chat/owner-action"])
    }

    private func reactionIntent(in model: ChatViewModel, emoji: String?) throws -> ChatViewModel.ReactionIntent {
        let view = try XCTUnwrap(model.messages.first?.reactionView)
        let action = try XCTUnwrap(view.actions.first { $0.emoji == emoji })
        return try XCTUnwrap(model.reactionIntent(for: view, action: action))
    }
}
