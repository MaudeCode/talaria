import SwiftUI
import XCTest
@testable import Talaria
import TalariaKit

/// The fixture chat's scripted runs, hosted in process (TAL-856): steering and stopping, clarifications in the
/// composer, and a full run that settles without duplicates. Where the keyboard frames the composer is the phone
/// check's (`app/docs/phone-checks.md`); here the composer's focus says whether it asked for the keyboard.
@MainActor
final class StreamHostedTests: XCTestCase {
    func testIdleNativeNoticesRefreshThroughTheViewedSessionStream() async throws {
        let window = try await hostFixtureChat([UITestFixtureURLProtocol.nativeNoticesArgument])
        _ = try await requireElement(in: window, label: "Project plugins were skipped")
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "native-notices-before")
        let attached = await awaitCondition { !UITestFixtureURLProtocol.nativeNoticeStreams.withLock { $0.isEmpty } }
        XCTAssertTrue(attached)
        UITestFixtureURLProtocol.advanceNativeNotices()
        _ = try await requireElement(in: window, label: "Plugin finished")
        let settledFrames = await awaitQuiet { [
            HostedAccessibility.element(in: window, label: "Project plugins were skipped")?.accessibilityFrame,
            HostedAccessibility.element(in: window, label: "Plugin finished")?.accessibilityFrame,
        ] }
        XCTAssertNotNil(settledFrames, "Native notices never settled")
        let warningFrame = try await requireElement(in: window, label: "Project plugins were skipped").accessibilityFrame
        let pluginFrame = try await requireElement(in: window, label: "Plugin finished").accessibilityFrame
        XCTAssertFalse(warningFrame.intersects(pluginFrame), "Native notices overlap after settling")
        attachHostedScreenshot(window, name: "native-notices-after")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Stop response"))
        UITestFixtureURLProtocol.advanceNativeNotices()
        let cleared = await awaitNoElement(in: window) { $0.accessibilityLabel == "Plugin finished" }
        XCTAssertTrue(cleared)
        _ = try await requireElement(in: window, label: "Project plugins were skipped")
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "native-notices-cleared")
        window.isHidden = true
        window.rootViewController = nil
        let released = await awaitCondition { UITestFixtureURLProtocol.nativeNoticeStreams.withLock { $0.isEmpty } }
        XCTAssertTrue(released)
    }

    func testLegacyWorkingStatusBeforePromptReading() async throws {
        for (size, name) in [(CGSize(width: 320, height: 844), "phone"), (HostedSize.padLandscape, "pad")] {
            let window = try await hostFixtureChat(["--ui-test-chat-controls"], size: size)
            _ = try await startControlsRun(in: window)
            _ = try await requireElement(in: window, label: "Hermes is working on the response")
            commitDisplay(of: window)
            attachHostedScreenshot(window, name: "legacy-working-\(name)")
            HostedAccessibility.activate(try await requireElement(in: window, label: "Stop response"))
            _ = try await requireElement(in: window, label: "Stopped")
            window.isHidden = true
        }
    }

    func testPromptReadingProgressOnNarrowPhone() async throws {
        try await checkPromptReading(size: CGSize(width: 320, height: 844), name: "phone")
    }

    func testPromptReadingProgressOnPad() async throws {
        try await checkPromptReading(size: HostedSize.padLandscape, name: "pad")
    }

    private func checkPromptReading(size: CGSize, name: String) async throws {
        let window = try await hostFixtureChat(["--ui-test-chat-controls", "--ui-test-chat-prompt-reading"], size: size)
        try await sendFromComposer("Read the local model prompt", in: window)
        let reading = try await requireElement(in: window) { $0.accessibilityLabel == "Hermes is reading the prompt, 42%" }
        XCTAssertTrue(window.bounds.contains(window.convert(reading.accessibilityFrame, from: nil)), "Progress is clipped")
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "prompt-reading-42-\(name)")
        try await sendFromComposer("Keep the fixture concise", in: window)
        _ = try await requireElement(in: window, label: "Hermes is reading the prompt")
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "prompt-reading-unknown-\(name)")
        HostedAccessibility.activate(try await requireElement(in: window, label: "Stop response"))
        let cleared = await awaitNoElement(in: window) { $0.accessibilityLabel?.contains("is reading the prompt") == true }
        XCTAssertTrue(cleared, "Stop left prompt-reading progress visible")
        _ = try await requireElement(in: window, label: "Stopped")
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "prompt-reading-stopped-\(name)")
    }

    func testProviderWarningsRemainVisibleWhileTheTurnContinues() async throws {
        let window = try await hostFixtureChat(["--ui-test-chat-controls", "--ui-test-chat-warnings"])
        _ = try await startControlsRun(in: window)
        let warning = "⚠️ custom stream drop — attempt 1/3 dropped, reconnecting"
        let notice = await awaitElement(in: window, where: label(warning))
        attachHostedScreenshot(window, name: "provider-warning-phone")
        XCTAssertNotNil(notice, "The server's warning was discarded")
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Stop response"))

        try await sendFromComposer("Keep the fixture concise", in: window)
        let diagnosis = "❌ Could not open a stream to provider.invalid after 3 attempts; the endpoint looks unreachable — try again in a moment."
        let finalNotice = await awaitElement(in: window, where: label(diagnosis))
        attachHostedScreenshot(window, name: "provider-diagnosis-phone")
        XCTAssertNotNil(finalNotice, "The closing diagnosis was discarded")
        XCTAssertNil(HostedAccessibility.element(in: window, label: warning))
        let stop = try await requireElement(in: window, label: "Stop response")
        HostedAccessibility.activate(stop)
    }

    private func label(_ text: String) -> (NSObject) -> Bool { { $0.accessibilityLabel == text } }
    private func labelContaining(_ text: String) -> (NSObject) -> Bool { { $0.accessibilityLabel?.contains(text) == true } }
    private func labelHasPrefix(_ text: String) -> (NSObject) -> Bool { { $0.accessibilityLabel?.hasPrefix(text) == true } }
    private func isEnabled(_ element: NSObject) -> Bool { !element.accessibilityTraits.contains(.notEnabled) }

    private func composerText(in window: UIWindow) async -> String? {
        await composerTextView(in: window)?.text
    }

    private func startControlsRun(in window: UIWindow) async throws -> NSObject {
        try await sendFromComposer("Run the deterministic fixture", in: window)
        return try await requireElement(in: window, label: "Waiting for control input.", "The controls run never streamed its opening")
    }

    /// A message sent during a run steers it and shows as a steering hint (TAL-300).
    func testChatStreamShowsTheSteeringHint() async throws {
        let window = try await hostFixtureChat(["--ui-test-chat-controls"])
        _ = try await startControlsRun(in: window)
        try await sendFromComposer("Keep the fixture concise", in: window)

        _ = try await requireElement(in: window, label: "Keep the fixture concise")
        let hint = await awaitElement(in: window, where: labelContaining("Steering hint"))
        XCTAssertNotNil(hint)
    }

    /// Stop ends a running turn and leaves the transcript and composer available (TAL-300).
    func testChatStreamSettlesAfterCancellation() async throws {
        let window = try await hostFixtureChat(["--ui-test-chat-controls"])
        _ = try await startControlsRun(in: window)
        let stop = try await requireElement(in: window, label: "Stop response")
        HostedAccessibility.activate(stop)

        let stopped = await awaitNoElement(in: window, where: label("Stop response"))
        XCTAssertTrue(stopped)
        _ = try await requireElement(in: window, label: "Stopped")
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Run the deterministic fixture"))
        let composer = await awaitElement(in: window, where: label("Message"))
        let input = await composerTextView(in: window, timeout: 0)
        XCTAssertTrue(composer != nil || input != nil, "The composer went away")
    }

    /// A run that ends while its chat is on screen counts as seen through its end, so the relay acknowledges its
    /// completion and its Live Activity ends without leaving the chat (TAL-1553).
    func testRunEndingOnScreenAcknowledgesItsCompletion() async throws {
        let fixture = try FixtureApp(["--ui-test-chat-controls"], for: self)
        var stamps: [Date] = []
        let window = try hostWindow(fixture.chat(try await fixture.session())
            .environment(\.acknowledgeViewedCompletionsForTesting) { through in
                stamps.append(through)
                return []
            })
        _ = try await startControlsRun(in: window)
        let opened = await awaitCondition { !stamps.isEmpty }
        XCTAssertTrue(opened, "Opening the chat acknowledged nothing")

        let ending = Date()
        HostedAccessibility.activate(try await requireElement(in: window, label: "Stop response"))
        let stopped = await awaitNoElement(in: window, where: label("Stop response"))
        XCTAssertTrue(stopped)
        let acknowledged = await awaitCondition { stamps.contains { $0 >= ending } }
        XCTAssertTrue(acknowledged, "The run that ended on screen was never acknowledged; stamps \(stamps), ended \(ending)")
    }

    /// A batch of questions shows its choices inside the composer without raising the keyboard, and resizes (TAL-367).
    func testBatchClarificationChoicesShowWithoutTheKeyboardAndResize() async throws {
        let window = try await hostFixtureChat(["--ui-test-chat-batch-clarification"])
        _ = try await requireElement(in: window, label: "What sounds best for a quiet evening?")
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "A movie"))
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "A book"))
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Question 1 of 2"))
        let composer = await composerTextView(in: window)
        XCTAssertFalse(composer?.isFirstResponder ?? false, "The batch raised the keyboard")

        let resize = try XCTUnwrap(HostedAccessibility.element(in: window, label: "Resize question area"))
        let originalTop = resize.accessibilityFrame.minY
        resize.accessibilityIncrement()
        resize.accessibilityIncrement()
        let grown = await awaitElement(in: window) {
            $0.accessibilityLabel == "Resize question area" && $0.accessibilityFrame.minY < originalTop - 30
        }
        XCTAssertNotNil(grown, "The question area did not grow")
    }

    /// TAL-1321: a running turn waits on its connection operation in the composer's panel; the answers go through the
    /// operation's route, the masked credential reaches only that route, and the turn goes on once it settles.
    func testAConnectionOperationIsAnsweredFromTheComposerPanel() async throws {
        UITestFixtureURLProtocol.resetConnectionOperation()
        defer { UITestFixtureURLProtocol.resetConnectionOperation() }
        let window = try await hostFixtureChat(["--ui-test-chat-connection"])
        _ = try await requireElement(in: window, label: "Connect Apps")
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Resize connection area"), "The panel is the clarification's, with its grip")
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Gmail, Waiting for authorization"))
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Runs: npx -y mcp-linear --api-key=***"))
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "connection-panel-open")

        HostedAccessibility.activate(try await requireElement(in: window, label: "Skip Gmail"))
        _ = try await requireElement(in: window, label: "Gmail, Skipped")
        HostedAccessibility.activate(try await requireElement(in: window, label: "Try again Notion"))
        _ = try await requireElement(in: window, label: "Notion, Connected")
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "connection-panel-mixed")

        let field = try XCTUnwrap(secureFields(in: window).first, "The install asks for its masked key")
        field.becomeFirstResponder()
        field.insertText("synthetic-secret")
        let approve = await awaitElement(in: window) {
            $0.accessibilityLabel == "Approve Linear" && !$0.accessibilityTraits.contains(.notEnabled)
        }
        let enabledApprove = try XCTUnwrap(approve, "Approve never enabled after typing")
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "connection-panel-secret-entry")
        HostedAccessibility.activate(enabledApprove)

        // The continuation joins the reply's text, so it reads alone only while nothing precedes it in the reply; on CI
        // it rendered as "Fixture finished.Agent continued" (TAL-2552).
        _ = try await requireElement(in: window, "The agent never continued") {
            $0.accessibilityLabel?.hasSuffix("Agent continued") == true
        }
        let state = UITestFixtureURLProtocol.connectionOperationState.withLock { $0 }
        XCTAssertEqual(state.answers.map { $0["action"] }, ["skip", "retry", "approve"])
        XCTAssertEqual(state.env, ["LINEAR_API_KEY": "synthetic-secret"])
        _ = try await requireElement(in: window, label: "Not Connected")
        commitDisplay(of: window)
        attachHostedScreenshot(window, name: "connection-panel-result")
        HostedAccessibility.activate(try await requireElement(in: window, label: "Close connection result"))
        let closed = await awaitNoElement(in: window) { $0.accessibilityLabel == "Not Connected" }
        XCTAssertTrue(closed)
    }

    private func secureFields(in view: UIView) -> [UITextField] {
        ((view as? UITextField).map { $0.isSecureTextEntry ? [$0] : [] } ?? []) + view.subviews.flatMap(secureFields(in:))
    }

    /// The chevrons page between the clarification's questions (TAL-367). TalariaKit's ClarificationTests owns that
    /// paging never submits.
    func testBatchClarificationChevronsPageBetweenQuestions() async throws {
        let window = try await hostFixtureChat(["--ui-test-chat-batch-clarification"])
        _ = try await requireElement(in: window, label: "What sounds best for a quiet evening?")
        HostedAccessibility.activate(try await requireElement(in: window, label: "Next question"))
        _ = try await requireElement(in: window, label: "Which drinks?")
        _ = try await requireElement(in: window, label: "Question 2 of 2")
        HostedAccessibility.activate(try await requireElement(in: window, label: "Previous question"))
        _ = try await requireElement(in: window, label: "What sounds best for a quiet evening?")
    }

    /// A batch submits typed and selected answers together (TAL-367).
    func testBatchClarificationDeliversTypedAndMultiSelectAnswers() async throws {
        let window = try await advanceToSecondClarificationQuestion()
        HostedAccessibility.activate(try await requireElement(in: window, label: "Tea"))
        HostedAccessibility.activate(try await requireElement(in: window, label: "Water"))
        let submit = await awaitElement(in: window) { $0.accessibilityLabel == "Submit clarification" && !$0.accessibilityTraits.contains(.notEnabled) }
        HostedAccessibility.activate(try XCTUnwrap(submit, "Submit never enabled"))

        _ = try await requireElement(in: window, label: "Agent received: A movie | Tea, Water")
        let restored = await composerText(in: window)
        XCTAssertEqual(restored, "Ordinary fixture draft")
    }

    private func advanceToSecondClarificationQuestion() async throws -> UIWindow {
        let window = try await hostFixtureChat(["--ui-test-chat-batch-clarification"])
        _ = try await requireElement(in: window, label: "What sounds best for a quiet evening?")
        try await typeIntoComposer("A movie", in: window)
        HostedAccessibility.activate(try await requireElement(in: window, label: "Next"))
        _ = try await requireElement(in: window, label: "Which drinks?")
        return window
    }

    /// Answering a clarification in the composer leaves the ordinary draft restored, and it stays after a reopen
    /// (TAL-187).
    func testClarificationRestoresOrdinaryDraftAfterAnswerAndNavigation() async throws {
        let fixture = try FixtureApp(["--ui-test-chat-clarification"], for: self)
        let session = try await fixture.session()
        let window = try hostWindow(fixture.chat(session))
        _ = try await requireElement(in: window, label: "Clarification Required")
        let empty = await composerText(in: window)
        XCTAssertEqual(empty, "")
        try await typeIntoComposer("Temporary fixture answer", in: window)
        HostedAccessibility.activate(try await requireElement(in: window, label: "Submit clarification"))
        let answered = await awaitNoElement(in: window, where: label("Clarification Required"))
        XCTAssertTrue(answered)
        _ = try await requireElement(in: window, label: "Agent received: Temporary fixture answer")
        let restored = await composerText(in: window)
        XCTAssertEqual(restored, "Ordinary fixture draft")
        window.isHidden = true

        // The reopened chat's composer, expanded or collapsed, holds the ordinary draft again.
        let reopened = try hostWindow(fixture.chat(session))
        let draftShown = await awaitElement(in: reopened) {
            $0.accessibilityLabel == "Ordinary fixture draft" || $0.accessibilityValue == "Ordinary fixture draft"
                || ($0 as? UITextView)?.text == "Ordinary fixture draft"
        }
        let input = await composerTextView(in: reopened, timeout: 0)
        XCTAssertTrue(draftShown != nil || input?.text == "Ordinary fixture draft", "The reopened chat lost its ordinary draft")
    }

    /// A running skill's missing secret opens the masked vault sheet over the chat, never the composer; the secret goes
    /// to the respond endpoint only and appears nowhere in the chat, draft, or transcript afterwards (TAL-1046).
    func testSkillSecretSheetSendsTheMaskedValueAndKeepsItOutOfTheChat() async throws {
        let fixture = try FixtureApp(["--ui-test-chat-skill-secret"], for: self)
        let session = try await fixture.session()
        let window = try hostWindow(fixture.chat(session))
        _ = try await requireElement(in: window, label: "Set Up example")
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Required for example setup"))
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Clarification Required"), "The secret prompt reached the composer")
        let secureField = await awaitElement(in: window) { ($0 as? UITextField)?.isSecureTextEntry == true }
        let field = try XCTUnwrap(secureField as? UITextField, "No masked field")
        attachHostedScreenshot(window, name: "skill-secret-sheet-empty")
        field.becomeFirstResponder()
        field.insertText("synthetic-skill-secret")
        settle()
        attachHostedScreenshot(window, name: "skill-secret-sheet-masked")
        let save = await awaitElement(in: window) { HostedAccessibility.identifier(of: $0) == "vault-prompt-submit" && self.isEnabled($0) }
        HostedAccessibility.activate(try XCTUnwrap(save, "Save never enabled"))

        let closed = await awaitNoElement(in: window, where: label("Set Up example"))
        XCTAssertTrue(closed)
        _ = try await requireElement(in: window, label: "Agent setup: Saved EXAMPLE_API_KEY")
        attachHostedScreenshot(window, name: "skill-secret-saved")
        let draft = await composerText(in: window)
        XCTAssertEqual(draft, "Ordinary fixture draft")
        XCTAssertTrue(HostedAccessibility.elements(in: window, labelContaining: "synthetic-skill-secret").isEmpty)
        XCTAssertFalse(HostedAccessibility.elements(in: window).contains {
            $0.accessibilityValue?.contains("synthetic-skill-secret") == true || ($0 as? UITextView)?.text.contains("synthetic-skill-secret") == true
        })
    }

    /// A full run streams its rows in order, takes an approval and a slash-text clarification answer in the composer,
    /// and after a reopen settles into the server's transcript once each, with the clipped tool result and the file
    /// edit's diff on request (TAL-331, TAL-448).
    func testChatStreamPreservesChronologyAndSettlesWithoutDuplication() async throws {
        let fixture = try FixtureApp(["--ui-test-chat-full"], for: self)
        let session = try await fixture.session()
        let viewModel = ChatViewModel(session: session, server: UITestFixtureEnvironment.serverURL, client: fixture.client,
                                      liveActivityManager: SpyChatLiveActivityManager(), networkPath: nil)
        let window = try hostWindow(fixture.chat(session, viewModel: viewModel))
        try await sendFromComposer("Run the deterministic fixture", in: window)

        _ = try await requireElement(in: window, label: "Run the deterministic fixture")
        _ = try await requireElement(in: window, label: "Approval required")
        let opening = try await requireElement(in: window, label: "Fixture opening.")
        let liveThinking = try await requireElement(in: window, where: labelContaining("Thought, Inspecting fixture"))
        let liveProgress = try await requireElement(in: window, label: "Fixture progress.")
        let liveTool = try await requireElement(in: window, where: labelContaining("Calling a tool, Running"))
        XCTAssertLessThan(opening.accessibilityFrame.minY, liveThinking.accessibilityFrame.minY)
        XCTAssertLessThan(liveThinking.accessibilityFrame.minY, liveProgress.accessibilityFrame.minY)
        XCTAssertLessThan(liveProgress.accessibilityFrame.minY, liveTool.accessibilityFrame.minY)
        // TAL-625: with every live row drawn and the approval still open, each streamed text shows once, not only after
        // the reopen.
        for once in ["Fixture opening.", "Fixture progress."] {
            let shown = HostedAccessibility.elements(in: window).filter(label(once))
            XCTAssertEqual(shown.count, 1, """
            Live \(once) is not shown once. TAL-625 trace: frames=\(shown.map(\.accessibilityFrame)) \
            live=\(viewModel.liveActivityRows.map { "\($0.id)|\($0.content)" }) \
            messages=\(viewModel.messages.map { "\($0.role ?? "")|\($0.messageId ?? "")|\($0.content ?? "")" }) \
            transcript=\(viewModel.displayedTranscriptMessages.map { "\($0.id)|\($0.assistantSegments.map(\.anchorID))" }) \
            streaming=\(viewModel.streamingAssistantMessageID ?? "nil") reasoning=\(viewModel.reasoningAnchorMessageID ?? "nil") \
            tool=\(viewModel.toolCallAnchorMessageID ?? "nil")
            """)
        }

        HostedAccessibility.activate(try await requireElement(in: window, label: "Allow once"))
        _ = try await requireElement(in: window, label: "Clarification Required")
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Which deterministic path should continue?"))
        _ = try await requireElement(in: window, label: "Fixture finished.")

        // The clarification uses only the composer, and slash text there is an answer, not a command.
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Use the deterministic path"))
        XCTAssertFalse(window.containsView(ofType: UITextField.self), "The clarification brought a separate text field")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Stop response"))
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Composer options"))
        let send = try await requireElement(in: window, label: "Submit clarification")
        XCTAssertFalse(isEnabled(send))
        try await typeIntoComposer("/interrupt is my answer", in: window)
        let enabled = await awaitElement(in: window) { $0.accessibilityLabel == "Submit clarification" && !$0.accessibilityTraits.contains(.notEnabled) }
        HostedAccessibility.activate(try XCTUnwrap(enabled, "Submit never enabled"))
        _ = try await requireElement(in: window, "The run's title never arrived", where: labelHasPrefix("Deterministic Stream Complete"))
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Clarification Required"))
        XCTAssertNil(HostedAccessibility.element(in: window, label: "/interrupt is my answer"))
        let settled = await awaitNoElement(in: window, where: label("Stop response"))
        XCTAssertTrue(settled)
        window.isHidden = true

        let reopened = try hostWindow(fixture.chat(session))
        _ = try await requireElement(in: reopened, "The reopened chat lost its title", where: labelHasPrefix("Deterministic Stream Complete"))
        let worked = try await requireElement(in: reopened, where: label("Worked"))
        HostedAccessibility.activate(worked)
        let reloadedOpening = try await requireElement(in: reopened, label: "Fixture opening.")
        let reloadedThinking = try await requireElement(in: reopened, where: labelContaining("Thought, Inspecting fixture"))
        let reloadedProgress = try await requireElement(in: reopened, label: "Fixture progress.")
        let reloadedTool = try await requireElement(in: reopened, where: labelContaining("Called a tool, Completed"))
        let reloadedFinished = try await requireElement(in: reopened, label: "Fixture finished.")
        XCTAssertLessThan(reloadedOpening.accessibilityFrame.minY, reloadedThinking.accessibilityFrame.minY)
        XCTAssertLessThan(reloadedThinking.accessibilityFrame.minY, reloadedProgress.accessibilityFrame.minY)
        XCTAssertLessThan(reloadedProgress.accessibilityFrame.minY, reloadedTool.accessibilityFrame.minY)
        XCTAssertLessThan(reloadedTool.accessibilityFrame.minY, reloadedFinished.accessibilityFrame.minY)
        for once in ["Run the deterministic fixture", "Fixture opening.", "Fixture progress.", "Fixture finished."] {
            XCTAssertEqual(HostedAccessibility.elements(in: reopened).filter(label(once)).count, 1, "\(once) is not shown once")
        }

        // TAL-331: the settled tool row the server clipped opens its whole result on request.
        HostedAccessibility.activate(reloadedTool)
        let showFullOutput = try await requireElement(in: reopened, label: "Show full output")
        HostedAccessibility.activate(showFullOutput)
        _ = try await requireElement(in: reopened, label: "fixture result, in full")
        XCTAssertNil(HostedAccessibility.element(in: reopened, label: "Show full output"))

        // TAL-448: a file edit shows the server's counts and expands to its diff, then collapses again.
        let editRow = try await requireElement(in: reopened, where: labelContaining("Edited src/app.ts, Completed, 2 added, 1 removed"))
        XCTAssertNil(HostedAccessibility.element(in: reopened, label: "+run(2)"))
        HostedAccessibility.activate(editRow)
        _ = try await requireElement(in: reopened, label: "+run(2)")
        XCTAssertNotNil(HostedAccessibility.element(in: reopened, label: "-run(1)"))
        XCTAssertNotNil(HostedAccessibility.element(in: reopened, label: "Lines 1-4"), "The server's hunk label heads the diff")
        XCTAssertNotNil(HostedAccessibility.element(in: reopened, label: "Diff truncated"))
        let collapsingRow = try await requireElement(in: reopened, where: labelContaining("Edited src/app.ts, Completed"))
        HostedAccessibility.activate(collapsingRow)
        let collapsed = await awaitNoElement(in: reopened, where: label("+run(2)"))
        XCTAssertTrue(collapsed)
    }
}
