import SwiftUI
import UIKit
import XCTest
@testable import Talaria
import TalariaKit

/// TAL-1321: a chat's connection operation renders from the shared contract example alone, with accessible fields, a
/// masked credential, the server's links and moves, and pending and terminal feedback.
@MainActor
final class ConnectionOperationHostedTests: XCTestCase {
    private struct Sent: Equatable {
        let move: ConnectorOperationMove
        let env: [String: String]?
    }

    private func hostOperation(
        _ edit: (inout [String: Any]) -> Void = { _ in },
        running: Set<String> = [],
        error: String? = nil,
        onOpen: @escaping (URL) -> Void = { _ in },
        onDismiss: @escaping () -> Void = {},
        onMove: @escaping (Sent) -> Void = { _ in }
    ) throws -> UIWindow {
        try hostWindow(
            ConnectionOperationContent(
                operation: try operation(edit),
                runningTargets: running,
                errorMessage: error,
                onMove: { onMove(Sent(move: $0, env: $1)) },
                onDismiss: onDismiss
            )
            .environment(\.openURL, OpenURLAction { onOpen($0); return .handled })
        )
    }

    private func hostMCPOperation(
        _ name: String,
        _ edit: (inout [String: Any]) -> Void = { _ in },
        running: Set<String> = [],
        error: String? = nil,
        onDismiss: @escaping () -> Void = {},
        onMove: @escaping (Sent) -> Void = { _ in }
    ) throws -> UIWindow {
        try hostWindow(
            ConnectionOperationContent(
                operation: try mcpOperation(name, edit),
                runningTargets: running,
                errorMessage: error,
                onMove: { onMove(Sent(move: $0, env: $1)) },
                onDismiss: onDismiss
            )
        )
    }

    func testEveryTargetStateRendersWithItsServerMoves() throws {
        let window = try hostOperation()
        for label in ["Connect Apps", "Continue", "Gmail, Waiting for authorization", "Authorize Gmail", "Skip Gmail",
                      "Linear, Starting", "Approve Linear", "Skip Linear", "Notion, Failed", "The link expired",
                      "Try again Notion", "Skip Notion", "Slack, Connected", "Jira, Skipped"] {
            XCTAssertNotNil(HostedAccessibility.element(in: window, label: label), "\(label): \(HostedAccessibility.labels(in: window))")
        }
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Skip Slack"), "A connected row offers nothing")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Authorize Linear"), "Only a server link is a link")
        attachHostedScreenshot(window, name: "connection-mixed-targets")
    }

    func testAuthorizeOpensTheServersLinkThroughThePlatform() throws {
        var opened: [URL] = []
        var moves: [Sent] = []
        let window = try hostOperation(onOpen: { opened.append($0) }, onMove: { moves.append($0) })
        let authorize = try XCTUnwrap(HostedAccessibility.element(in: window, label: "Authorize Gmail"))
        XCTAssertTrue(authorize.accessibilityTraits.contains(.link))
        HostedAccessibility.activate(authorize)
        XCTAssertEqual(opened.map(\.absoluteString), ["https://vendor.example.test/authorize/conn-native?state=opaque-state"])
        XCTAssertEqual(moves, [], "Opening a link answers nothing")
    }

    func testACredentialIsMaskedRequiredAndForgottenOnceSent() async throws {
        var moves: [Sent] = []
        let window = try hostOperation(onMove: { moves.append($0) })
        let fields = textFields(in: window)
        XCTAssertEqual(fields.map(\.isSecureTextEntry), [true])
        XCTAssertEqual(fields.map(\.textContentType), [nil], "AutoFill never offers Talaria's own credentials")
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "API key"), "VoiceOver names the field by the server's label")
        let approve = try XCTUnwrap(HostedAccessibility.element(in: window, label: "Approve Linear"))
        XCTAssertTrue(approve.accessibilityTraits.contains(.notEnabled), "A required credential comes first")

        let field = try XCTUnwrap(fields.first)
        field.becomeFirstResponder()
        field.insertText("synthetic-secret")
        settle()
        let ready = await awaitElement(in: window) {
            $0.accessibilityLabel == "Approve Linear" && !$0.accessibilityTraits.contains(.notEnabled)
        }
        HostedAccessibility.activate(try XCTUnwrap(ready, "Approve never enabled after typing"))
        settle()

        XCTAssertEqual(moves, [Sent(move: .row(.approve, target: "linear"), env: ["LINEAR_API_KEY": "synthetic-secret"])])
        XCTAssertEqual(textFields(in: window).map { $0.text ?? "" }, [""], "The sent credential is not kept in the panel")
        attachHostedScreenshot(window, name: "connection-credential-sent")
    }

    func testSkipRetryAndContinueSendTheExactMove() throws {
        var moves: [Sent] = []
        let window = try hostOperation(onMove: { moves.append($0) })
        for label in ["Skip Gmail", "Try again Notion", "Continue"] {
            HostedAccessibility.activate(try XCTUnwrap(HostedAccessibility.element(in: window, label: label)))
        }
        XCTAssertEqual(moves, [
            Sent(move: .row(.skip, target: "gmail"), env: nil),
            Sent(move: .row(.retry, target: "notion"), env: nil),
            Sent(move: .continueWithoutTheRest, env: nil)
        ])
    }

    func testARunningMoveShowsBusyOnItsOwnControlAndItsErrorShows() throws {
        let message = "That move is not open on this connection."
        let window = try hostOperation(running: ["notion"], error: message)
        let retry = try XCTUnwrap(HostedAccessibility.element(in: window, label: "Try again Notion"))
        XCTAssertTrue(retry.accessibilityTraits.contains(.notEnabled))
        XCTAssertEqual(retry.accessibilityValue, "In progress")
        let skipGmail = try XCTUnwrap(HostedAccessibility.element(in: window, label: "Skip Gmail"))
        XCTAssertFalse(skipGmail.accessibilityTraits.contains(.notEnabled), "Busy stays on the control that started it")
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: message))
        attachHostedScreenshot(window, name: "connection-pending-and-error")
    }

    func testASettledOperationShowsItsResultAndCloses() throws {
        var closed = 0
        let window = try hostOperation({ view in
            view["settled"] = true
            view["outcome"] = "not_connected"
            view["can_continue"] = false
            view["targets"] = (view["targets"] as? [[String: Any]])?.map { target in
                target.merging(["connect_url": NSNull(), "actions": [], "env_fields": []]) { $1 }
            }
        }, onDismiss: { closed += 1 })
        XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Not Connected"), "\(HostedAccessibility.labels(in: window))")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Continue"))
        XCTAssertTrue(textFields(in: window).isEmpty, "A settled operation asks for nothing")
        attachHostedScreenshot(window, name: "connection-terminal-result")
        HostedAccessibility.activate(try XCTUnwrap(HostedAccessibility.element(in: window, label: "Close connection result")))
        XCTAssertEqual(closed, 1)
    }

    /// TAL-1907's consent line renders unchanged when the server sends it; a row whose `launch` is null has none.
    func testAnInstallShowsWhatItRunsOnlyWhenTheServerSaysSo() throws {
        let withLaunch = try hostOperation()
        let line = try XCTUnwrap(operation { _ in }.targets[1].launch?.target)
        for label in ["Runs: \(line)", "Working dir: /workspace/linear", "Env: LINEAR_API_KEY"] {
            XCTAssertNotNil(HostedAccessibility.element(in: withLaunch, label: label), "\(label): \(HostedAccessibility.labels(in: withLaunch))")
        }
        attachHostedScreenshot(withLaunch, name: "connection-launch")
        withLaunch.isHidden = true

        let without = try hostOperation({ view in
            view["targets"] = (view["targets"] as? [[String: Any]])?.map { $0.merging(["launch": NSNull()]) { $1 } }
        })
        XCTAssertTrue(HostedAccessibility.elements(in: without, labelContaining: "Runs:").isEmpty)
        XCTAssertNotNil(HostedAccessibility.element(in: without, label: "Approve Linear"), "The row is the same without it")
    }

    /// TAL-3117: an MCP update renders the server's action title, update button, previous-target diff, and settled tool count.
    func testMCPUpdateShowsActionTitleDiffButtonAndToolCount() throws {
        var moves: [Sent] = []
        let window = try hostMCPOperation("update", onMove: { moves.append($0) })
        for label in [
            "Update MCP servers",
            "Fs, Starting",
            "Updates existing server 'fs'",
            "Runs: npx -y @mcp/fs /new",
            "Previously: npx -y @mcp/fs /old",
            "Working dir: /work",
            "Env: FS_ROOT",
            "Update Fs",
            "Skip Fs",
            "Search, Updated · 5 tools",
        ] {
            XCTAssertNotNil(HostedAccessibility.element(in: window, label: label), "\(label): \(HostedAccessibility.labels(in: window))")
        }
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Approve Fs"))
        HostedAccessibility.activate(try XCTUnwrap(HostedAccessibility.element(in: window, label: "Update Fs")))
        XCTAssertEqual(moves, [Sent(move: .row(.approve, target: "fs"), env: nil)])
        attachHostedScreenshot(window, name: "connection-mcp-update")
    }

    /// TAL-3117: an MCP disable renders the server's disable heading, button, and settled done state.
    func testMCPDisableShowsActionTitleButtonAndDoneState() throws {
        let window = try hostMCPOperation("disable")
        for label in [
            "Disable MCP servers",
            "Fs, Starting",
            "Runs: npx -y @mcp/fs /new",
            "Disable Fs",
            "Skip Fs",
            "Old, Disabled",
        ] {
            XCTAssertNotNil(HostedAccessibility.element(in: window, label: label), "\(label): \(HostedAccessibility.labels(in: window))")
        }
        XCTAssertTrue(HostedAccessibility.elements(in: window, labelContaining: "Previously:").isEmpty)
        attachHostedScreenshot(window, name: "connection-mcp-disable")
    }

    /// TAL-3117: an MCP remove renders its action copy and hides launch lines even if a payload includes one.
    func testMCPRemoveShowsActionTitleButtonDoneStateAndHidesLaunch() throws {
        let window = try hostMCPOperation("remove")
        for label in [
            "Remove MCP servers",
            "Fs, Starting",
            "Remove Fs",
            "Skip Fs",
            "Gone, Removed",
        ] {
            XCTAssertNotNil(HostedAccessibility.element(in: window, label: label), "\(label): \(HostedAccessibility.labels(in: window))")
        }
        XCTAssertTrue(HostedAccessibility.elements(in: window, labelContaining: "Runs:").isEmpty)
        XCTAssertTrue(HostedAccessibility.elements(in: window, labelContaining: "Connects to:").isEmpty)
        attachHostedScreenshot(window, name: "connection-mcp-remove")
        window.isHidden = true

        let withLaunchPayload = try hostMCPOperation("remove", { view in
            var targets = (view["targets"] as? [[String: Any]]) ?? []
            targets[0]["launch"] = ["kind": "stdio", "target": "npx -y @mcp/fs /old", "env": [], "cwd": NSNull()]
            view["targets"] = targets
        })
        XCTAssertTrue(HostedAccessibility.elements(in: withLaunchPayload, labelContaining: "Runs:").isEmpty, "Remove hides launch lines even when launch is present")
        XCTAssertNotNil(HostedAccessibility.element(in: withLaunchPayload, label: "Remove Fs"))
    }

    /// TAL-3117: install copy, singular tool count, and settled MCP outcome headings follow server fields; legacy payloads keep Connect Apps.
    func testMCPInstallAndSettledOutcomeShowSingularToolCountAndLocalizedTitle() throws {
        let install = try hostMCPOperation("update", { view in
            view["card_action"] = "install"
            var targets = (view["targets"] as? [[String: Any]]) ?? []
            targets[0]["detail"] = ""
            targets[0]["update"] = false
            targets[0]["display_action"] = "install"
            if var launch = targets[0]["launch"] as? [String: Any] {
                launch["previous_target"] = NSNull()
                targets[0]["launch"] = launch
            }
            targets[1]["update"] = false
            targets[1]["display_action"] = "install"
            targets[1]["done_state"] = "installed"
            targets[1]["tool_count"] = 1
            view["targets"] = targets
        })
        for label in ["Add MCP servers", "Install Fs", "Search, Installed · 1 tool"] {
            XCTAssertNotNil(HostedAccessibility.element(in: install, label: label), "\(label): \(HostedAccessibility.labels(in: install))")
        }
        XCTAssertTrue(HostedAccessibility.elements(in: install, labelContaining: "Previously:").isEmpty)
        attachHostedScreenshot(install, name: "connection-mcp-install")
        install.isHidden = true

        let settledRemove = try hostMCPOperation("remove", { view in
            view["settled"] = true
            view["outcome"] = "connected"
            view["can_continue"] = false
            view["targets"] = (view["targets"] as? [[String: Any]])?.map { target in
                target.merging(["actions": [], "state": "connected", "done_state": "removed"]) { $1 }
            }
        })
        XCTAssertNotNil(HostedAccessibility.element(in: settledRemove, label: "Removed"), "\(HostedAccessibility.labels(in: settledRemove))")
    }

    private func operation(_ edit: (inout [String: Any]) -> Void) throws -> ConnectorOperationView {
        var view = try XCTUnwrap((try connectorsFixture()["native_connection"] as? [String: Any])?["view"] as? [String: Any])
        edit(&view)
        return try decodeOperation(view)
    }

    private func mcpOperation(_ name: String, _ edit: (inout [String: Any]) -> Void) throws -> ConnectorOperationView {
        var view = try XCTUnwrap((try connectorsFixture()["mcp_operations"] as? [String: Any])?[name] as? [String: Any])
        edit(&view)
        return try decodeOperation(view)
    }

    private func decodeOperation(_ view: [String: Any]) throws -> ConnectorOperationView {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(ConnectorOperationView.self, from: JSONSerialization.data(withJSONObject: view))
    }

    private func connectorsFixture() throws -> [String: Any] {
        // app/TalariaTests/<file> -> repository root
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("contracts/fixtures/connectors.json"))) as? [String: Any])
    }

    private func textFields(in view: UIView) -> [UITextField] {
        (view as? UITextField).map { [$0] } ?? view.subviews.flatMap(textFields(in:))
    }
}
