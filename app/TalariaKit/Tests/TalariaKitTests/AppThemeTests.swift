import SwiftUI
import XCTest
import UserNotifications
@testable import TalariaKit

final class AppThemeTests: XCTestCase {
    func testStoredValueFallsBackToSystemForUnknownRawValue() {
        XCTAssertEqual(AppTheme.storedValue("unexpected"), .system)
    }

    func testThemeMapsToExpectedColorScheme() {
        XCTAssertNil(AppTheme.system.colorScheme)
        XCTAssertEqual(AppTheme.light.colorScheme, .light)
        XCTAssertEqual(AppTheme.dark.colorScheme, .dark)
    }

    func testHeaderLogoColorNormalizesStoredHexValues() {
        XCTAssertEqual(HeaderLogoColor.normalizedHex("#5b7cff"), "#5B7CFF")
        XCTAssertEqual(HeaderLogoColor.normalizedHex(" ff3b30 "), "#FF3B30")
        XCTAssertNil(HeaderLogoColor.normalizedHex("#123"))
        XCTAssertNil(HeaderLogoColor.normalizedHex("#GG0000"))
    }

    func testHeaderLogoColorDisplayNameUsesPresetOrCustomFallback() {
        XCTAssertEqual(HeaderLogoColor.displayName(for: "#FFD700"), "Yellow")
        XCTAssertEqual(HeaderLogoColor.displayName(for: "#123456"), "Custom")
        XCTAssertEqual(HeaderLogoColor.displayName(for: "not-a-color"), "Yellow")
    }

    func testHeaderLogoColorFormatsRGBComponentsAsHex() {
        XCTAssertEqual(HeaderLogoColor.hexString(red: 1, green: 0, blue: 0.5), "#FF0080")
        XCTAssertEqual(HeaderLogoColor.hexString(red: -0.2, green: 1.2, blue: 0), "#00FF00")
    }

    func testRTLLayoutHorizontalOffsetMirrorsUnderRightToLeft() {
        XCTAssertEqual(RTLLayout.horizontalOffset(6, isRightToLeft: false), 6)
        XCTAssertEqual(RTLLayout.horizontalOffset(6, isRightToLeft: true), -6)
        XCTAssertEqual(RTLLayout.horizontalOffset(-4, isRightToLeft: true), 4)
        XCTAssertEqual(RTLLayout.horizontalOffset(0, isRightToLeft: true), 0)
    }

    func testRTLDisclosureChevronRotationReversesUnderRightToLeft() {
        // Collapsed: no rotation regardless of direction.
        XCTAssertEqual(RTLLayout.disclosureChevronRotationDegrees(isExpanded: false, isRightToLeft: false), 0)
        XCTAssertEqual(RTLLayout.disclosureChevronRotationDegrees(isExpanded: false, isRightToLeft: true), 0)
        // Expanded: clockwise in LTR, counter-clockwise in RTL so it still points down.
        XCTAssertEqual(RTLLayout.disclosureChevronRotationDegrees(isExpanded: true, isRightToLeft: false), 90)
        XCTAssertEqual(RTLLayout.disclosureChevronRotationDegrees(isExpanded: true, isRightToLeft: true), -90)
    }

    func testHeaderLogoColorChoosesReadableForeground() {
        XCTAssertTrue(HeaderLogoColor.prefersDarkForeground(for: "#FFD700"))
        XCTAssertTrue(HeaderLogoColor.prefersDarkForeground(for: "#FFFFFF"))
        XCTAssertFalse(HeaderLogoColor.prefersDarkForeground(for: "#5B7CFF"))
        XCTAssertFalse(HeaderLogoColor.prefersDarkForeground(for: "#AF52DE"))
    }

    func testSessionIdentityInitialsPreferStoredValueThenDisplayName() {
        XCTAssertEqual(
            SessionIdentitySettings.displayInitials(
                displayName: "Ada Lovelace",
                storedInitials: " hm ",
                fallbackFullName: "Fallback Person"
            ),
            "HM"
        )
        XCTAssertEqual(
            SessionIdentitySettings.displayInitials(
                displayName: "Ada Lovelace",
                storedInitials: "",
                fallbackFullName: "Fallback Person"
            ),
            "AL"
        )
        XCTAssertEqual(
            SessionIdentitySettings.displayInitials(
                displayName: "",
                storedInitials: "",
                fallbackFullName: ""
            ),
            "UZ"
        )
    }

    func testSessionIdentityInitialsNormalizeUserInput() {
        XCTAssertEqual(SessionIdentitySettings.normalizedInitials(" u-z!9 "), "UZ9")
        XCTAssertEqual(SessionIdentitySettings.normalizedInitials("abcd"), "ABC")
    }
}

final class SettingsNavigationTests: XCTestCase {
    func testRootContainsOnlyCategoryDestinations() {
        var expected = [
            "appearance", "chat", "navigation", "notifications", "speech", "models", "providers", "tools",
            "profiles", "workspaces", "system", "logs", "servers", "liveActivitiesAndWidgets",
            "siriAndShortcuts", "dataAndStorage", "about"
        ]
        #if DEBUG
        expected.append("developer")
        #endif
        XCTAssertEqual(SettingsCategory.rootCategories.map(\.rawValue), expected)
    }

    func testSharedSettingsTaxonomyMatchesContractExceptAppAbout() throws {
        struct Taxonomy: Decodable {
            let sections: [String]
            let groups: [String: String]
        }
        let taxonomy = try JSONDecoder().decode(Taxonomy.self, from: sharedContractFixture("settings-sections"))
        let shared = SettingsCategory.rootCategories.filter { taxonomy.sections.contains($0.rawValue) && $0 != .about }
        XCTAssertEqual(shared.map(\.rawValue), taxonomy.sections.filter { id in shared.contains { $0.rawValue == id } })
        for category in shared {
            XCTAssertEqual(category.group.rawValue, taxonomy.groups[category.rawValue], category.rawValue)
        }
        // About describes the installed App, so it is the one shared id with a device-local home.
        XCTAssertEqual(SettingsCategory.about.group, .device)
    }

    func testEveryIndexedSettingBelongsToItsStorageGroup() {
        XCTAssertEqual(Set(SettingsIndex.allCases.map(\.id)).count, SettingsIndex.allCases.count)
        for entry in SettingsIndex.allCases {
            let allowed: Set<SettingsCategory.Group>
            switch entry.scope {
            // TAL-2859: the assistant voice sits on Speech beside the voice settings it pairs with, as on Web.
            case .profile where entry.category == .speech: allowed = [.interface]
            case .profile: allowed = [.profile]
            case .server: allowed = [.server]
            // These device switches sit beside the server capabilities they expose (TAL-2381, TAL-1661).
            case .device where entry == .systemScreen || entry == .systemFeedbackOnScreenshot: allowed = [.server]
            case .device, .synced: allowed = [.interface, .device]
            // The server's interface settings, and the one a Live Activity reads (TAL-2341), which sits with its other switches.
            case .interface: allowed = [.interface, .device]
            }
            XCTAssertTrue(allowed.contains(entry.category.group), "\(entry.id): \(entry.scope) belongs outside \(entry.category.group)")
        }
    }

    func testSettingsSearchUsesLocalizedTitlesAndSectionsIgnoringCaseAndDiacritics() {
        XCTAssertTrue(SettingsIndex.search("THÍNKING", locale: Locale(identifier: "en_US")).contains(.chatExpandThinkingByDefault))
        XCTAssertTrue(SettingsIndex.search("composér", locale: Locale(identifier: "en_US")).contains(.chatSendWith))
        XCTAssertTrue(SettingsIndex.search("not-a-real-setting-87321").isEmpty)
        XCTAssertTrue(SettingsIndex.search("  ").isEmpty)
    }

    /// TAL-2844: page titles, group headers and row labels are sentence case; only proper nouns keep capitals.
    func testSettingsTitlesHeadersAndLabelsAreSentenceCase() {
        let properNouns = ["Talaria Relay", "Talaria", "Hermes", "Agent", "Web", "iCloud", "iOS", "Siri", "Shortcuts", "Live Activities", "Live Activity",
                           "Apple", "Face ID", "Git", "Claude Code", "Lock Screen", "Time Sensitive", "App Default"]
        let labels = SettingsCategory.rootCategories.map(\.title) + SettingsCategory.Group.allCases.map(\.title)
            + SettingsIndex.allCases.flatMap { [$0.title, $0.section, $0.categoryTitle] }
        let titleCase = labels.filter { label in
            properNouns.reduce(label) { $0.replacingOccurrences(of: $1, with: "x") }
                .split { !$0.isLetter }.dropFirst()
                .contains { $0.first?.isUppercase == true && $0.contains(where: \.isLowercase) }
        }
        XCTAssertEqual(Set(titleCase), [])
    }

    func testExternalSettingsDestinationsOpenTheirOwningCategory() {
        XCTAssertEqual(SettingsScrollAnchor.servers.category, .servers)
        XCTAssertEqual(SettingsScrollAnchor.providerQuotas.category, .providers)
        XCTAssertEqual(SettingsScrollAnchor.system.category.rawValue, "system")
        let row = SettingsScrollAnchor.setting(.chatExpandThinkingByDefault)
        XCTAssertEqual(row.category, .chats)
        XCTAssertEqual(row.identifier, "settings-chat-expand-thinking-by-default")
        XCTAssertEqual(row.pane, .indexed(row))
    }
}

final class PrimaryActionTintSettingsTests: XCTestCase {
    func testStorageKeyIsStable() {
        XCTAssertEqual(
            PrimaryActionTintSettings.isEnabledKey,
            "appearance.tintsPrimaryActionsWithThemeColor"
        )
    }

    func testUsesThemeColorRequiresBothEnabledAndInteractive() {
        XCTAssertTrue(
            PrimaryActionTintSettings.usesThemeColor(isEnabled: true, controlIsEnabled: true)
        )
        XCTAssertFalse(
            PrimaryActionTintSettings.usesThemeColor(isEnabled: false, controlIsEnabled: true)
        )
        XCTAssertFalse(
            PrimaryActionTintSettings.usesThemeColor(isEnabled: true, controlIsEnabled: false)
        )
        XCTAssertFalse(
            PrimaryActionTintSettings.usesThemeColor(isEnabled: false, controlIsEnabled: false)
        )
    }
}

final class ChatLayoutDirectionSettingsTests: XCTestCase {
    func testRTLChatLayoutKeyIsStable() {
        XCTAssertEqual(
            ChatTranscriptDisplaySettings.rtlChatLayoutEnabledKey,
            "chatTranscript.rtlChatLayoutEnabled"
        )
    }

    func testChatLayoutDirectionFollowsToggle() {
        XCTAssertEqual(ChatTranscriptDisplaySettings.chatLayoutDirection(rtlEnabled: true), .rightToLeft)
        XCTAssertEqual(ChatTranscriptDisplaySettings.chatLayoutDirection(rtlEnabled: false), .leftToRight)
    }

    func testRightToLeftLanguageDetectionUsesPrimaryPreferredLanguage() {
        // RTL primaries auto-enable, including region-qualified identifiers.
        for rtl in [["ar-SA", "en-US"], ["he"], ["fa-IR"], ["ur"]] {
            XCTAssertTrue(
                ChatTranscriptDisplaySettings.isRightToLeftLanguage(preferredLanguages: rtl),
                "expected RTL for \(rtl)"
            )
        }
        // LTR primaries stay off — even when an RTL language is further down the list.
        for ltr in [["en-US"], ["de"], ["de", "ar"], []] {
            XCTAssertFalse(
                ChatTranscriptDisplaySettings.isRightToLeftLanguage(preferredLanguages: ltr),
                "expected LTR for \(ltr)"
            )
        }
    }
}

final class CodeBlockWrappingSettingsTests: XCTestCase {
    func testWrapsCodeBlockLinesKeyIsStable() {
        XCTAssertEqual(
            ChatTranscriptDisplaySettings.wrapsCodeBlockLinesKey,
            "chatTranscript.wrapsCodeBlockLines"
        )
    }

    /// Wrap mode concatenates a line's 500-char segments back into one `Text`, so
    /// joining them must reproduce the source line exactly (no dropped/duplicated
    /// characters) even when the line is split into several segments.
    func testPlainFormatterSegmentsRejoinLosslessly() throws {
        let longLine = String(repeating: "abcde", count: 240) // 1200 chars > 2x maxSegmentLength
        let lines = MarkdownPlainCodeFormatter.lines(in: longLine)

        XCTAssertEqual(lines.count, 1)
        let line = try XCTUnwrap(lines.first)
        XCTAssertGreaterThan(line.segments.count, 1, "A 1200-char line should split into multiple segments")
        XCTAssertEqual(line.segments.map(\.text).joined(), longLine)
    }

    /// The highlighted wrap path concatenates `MarkdownAttributedCodeFormatter`
    /// segments back into one `Text`, so the segments must rejoin losslessly *and*
    /// preserve their syntax-highlight attributes — including across a 500-char
    /// segment boundary.
    func testAttributedFormatterSegmentsRejoinLosslesslyPreservingAttributes() throws {
        let source = String(repeating: "x", count: 1200)
        let attributed = NSMutableAttributedString(string: source)
        // An attribute spanning the first 500-char boundary (480..<520) must survive.
        attributed.addAttribute(.kern, value: NSNumber(value: 3), range: NSRange(location: 480, length: 40))

        let lines = MarkdownAttributedCodeFormatter.lines(in: attributed)
        XCTAssertEqual(lines.count, 1)
        let line = try XCTUnwrap(lines.first)
        XCTAssertGreaterThan(line.segments.count, 1, "A 1200-char line should split into multiple segments")

        let rejoined = NSMutableAttributedString()
        for segment in line.segments {
            rejoined.append(segment.attributedText)
        }

        XCTAssertEqual(rejoined.string, source)
        XCTAssertEqual(rejoined.attribute(.kern, at: 490, effectiveRange: nil) as? NSNumber, NSNumber(value: 3))
        XCTAssertEqual(rejoined.attribute(.kern, at: 510, effectiveRange: nil) as? NSNumber, NSNumber(value: 3))
        XCTAssertNil(rejoined.attribute(.kern, at: 600, effectiveRange: nil))
    }
}

@MainActor
final class ResponseCompletionNotificationServiceTests: XCTestCase {
    func testOnlyCompletedAndFailedRunsHaveANotificationOutcome() {
        XCTAssertEqual(ResponseCompletionOutcome(status: .complete), .completed)
        XCTAssertEqual(ResponseCompletionOutcome(status: .failed), .failed)
        // A user Stop never notifies.
        XCTAssertNil(ResponseCompletionOutcome(status: .cancelled))
        XCTAssertNil(ResponseCompletionOutcome(status: .responding))
    }

    func testRequestWithoutSessionHasNoRouteOrThreadAndKeepsUniqueIdentifier() {
        for sessionID in [nil, ""] {
            let request = ResponseCompletionNotificationRequest(
                sessionID: sessionID, publisherID: "https://replies.test", chatTitle: "Chat", outcome: .completed
            )
            let notification = request.notificationRequest
            XCTAssertTrue(notification.content.userInfo.isEmpty)
            XCTAssertTrue(notification.content.threadIdentifier.isEmpty)
            XCTAssertNotEqual(notification.identifier, request.notificationRequest.identifier)
        }
    }

    func testRequestNamesTheChatAndTheOutcome() {
        let completed = ResponseCompletionNotificationRequest(sessionID: "s", chatTitle: "Deploy plan", outcome: .completed)
        XCTAssertEqual(completed.title, "Deploy plan")
        XCTAssertEqual(completed.body, "Response complete")

        let failed = ResponseCompletionNotificationRequest(sessionID: "s", chatTitle: "Deploy plan", outcome: .failed)
        XCTAssertEqual(failed.title, "Deploy plan")
        XCTAssertEqual(failed.body, "Response failed")
    }

    func testRequestFallsBackToHermesForAnEmptyChatTitle() {
        for chatTitle in [nil, "", "  \n"] {
            let request = ResponseCompletionNotificationRequest(sessionID: "s", chatTitle: chatTitle, outcome: .failed)
            XCTAssertEqual(request.title, "Hermes")
        }
    }

    func testSchedulesEachAllowedOutcomeWithItsChatAndPublisher() async throws {
        for outcome in [ResponseCompletionOutcome.completed, .failed] {
            let scheduler = SpyResponseCompletionNotificationScheduler(status: .authorized)

            let didSchedule = await ResponseCompletionNotificationService.scheduleResponseCompletedIfAllowed(
                server: URL(string: "https://Replies.test:443/app")!,
                sessionID: "session-abc",
                chatTitle: "Deploy plan",
                outcome: outcome,
                preferenceEnabled: true,
                sceneIsActive: false,
                scheduler: scheduler
            )

            XCTAssertTrue(didSchedule)
            XCTAssertEqual(scheduler.authorizationStatusCallCount, 1)
            XCTAssertEqual(scheduler.scheduledRequests.count, 1)
            let request = try XCTUnwrap(scheduler.scheduledRequests.first)
            XCTAssertEqual(request.chatTitle, "Deploy plan")
            XCTAssertEqual(request.outcome, outcome)
            let payload = request.notificationRequest.content.userInfo
            XCTAssertEqual(payload[SessionNotificationRefresh.publisherIDKey] as? String, "https://replies.test")
            let url = try XCTUnwrap(SessionNotificationRefresh.sessionURL(userInfo: payload))
            XCTAssertEqual(TalariaDeepLink.sessionID(from: url), "session-abc")
            XCTAssertEqual(TalariaDeepLink.publisherID(from: url), "https://replies.test")
        }
    }

    func testOnlyNotificationsForTheSameServerAndChatShareAReplacementIdentifier() {
        let publisher = "https://replies.test"
        func notification(
            _ sessionID: String, on server: String, outcome: ResponseCompletionOutcome = .completed
        ) -> UNNotificationRequest {
            ResponseCompletionNotificationRequest(
                sessionID: sessionID, publisherID: server, chatTitle: "Chat", outcome: outcome
            ).notificationRequest
        }

        let first = notification("session-abc", on: publisher)
        let next = notification("session-abc", on: publisher, outcome: .failed)
        XCTAssertEqual(first.identifier, next.identifier)
        XCTAssertEqual(first.content.threadIdentifier, first.identifier)
        XCTAssertEqual(next.content.threadIdentifier, next.identifier)
        XCTAssertNotEqual(first.identifier, notification("session-def", on: publisher).identifier)
        let otherServer = "https://replies.test-alt"
        XCTAssertNotEqual(first.identifier, notification("session-abc", on: otherServer).identifier)
        XCTAssertNotEqual(
            notification("alt-session-abc", on: publisher).identifier,
            notification("session-abc", on: otherServer).identifier
        )
    }

    func testDoesNotScheduleEitherOutcomeWhenAGateBlocks() async {
        // (preference — false when the relay owns completion alerts, authorization, scene active)
        let blockedGates: [(Bool, UNAuthorizationStatus, Bool)] = [
            (false, .authorized, false),
            (true, .denied, false),
            (true, .notDetermined, false),
            (true, .authorized, true),
        ]
        for outcome in [ResponseCompletionOutcome.completed, .failed] {
            for (preferenceEnabled, status, sceneIsActive) in blockedGates {
                let scheduler = SpyResponseCompletionNotificationScheduler(status: status)

                let didSchedule = await ResponseCompletionNotificationService.scheduleResponseCompletedIfAllowed(
                    server: URL(string: "https://replies.test")!,
                    sessionID: "session-abc",
                    chatTitle: "Deploy plan",
                    outcome: outcome,
                    preferenceEnabled: preferenceEnabled,
                    sceneIsActive: sceneIsActive,
                    scheduler: scheduler
                )

                XCTAssertFalse(didSchedule)
                XCTAssertTrue(scheduler.scheduledRequests.isEmpty)
            }
        }
    }
}

final class ResponseCompletionNotificationTrackerTests: XCTestCase {
    func testDefersBackgroundTaskEndUntilNormalCompletionContextIsHandled() {
        var tracker = ResponseCompletionNotificationTracker()

        XCTAssertTrue(tracker.shouldEndBackgroundTaskOnStreamInactive(completionTrigger: 0))
        XCTAssertFalse(tracker.shouldEndBackgroundTaskOnStreamInactive(completionTrigger: 1))

        let context = tracker.completionContext(completionTrigger: 1, sceneIsActive: false)

        XCTAssertEqual(context, ResponseCompletionNotificationCompletionContext(sceneIsActive: false))
        XCTAssertTrue(tracker.shouldEndBackgroundTaskOnStreamInactive(completionTrigger: 1))
        // The same completion trigger is consumed only once.
        XCTAssertNil(tracker.completionContext(completionTrigger: 1, sceneIsActive: false))
    }

    func testCompletionContextCapturesSceneStateAtCompletion() {
        var tracker = ResponseCompletionNotificationTracker()

        let context = tracker.completionContext(completionTrigger: 1, sceneIsActive: true)

        XCTAssertEqual(context, ResponseCompletionNotificationCompletionContext(sceneIsActive: true))
    }
}

@MainActor
final class SpyResponseCompletionNotificationScheduler: ResponseCompletionNotificationScheduling {
    private let status: UNAuthorizationStatus
    private(set) var authorizationStatusCallCount = 0
    private(set) var scheduledRequests: [ResponseCompletionNotificationRequest] = []

    init(status: UNAuthorizationStatus) {
        self.status = status
    }

    func authorizationStatus() async -> UNAuthorizationStatus {
        authorizationStatusCallCount += 1
        return status
    }

    func schedule(_ request: ResponseCompletionNotificationRequest) async {
        scheduledRequests.append(request)
    }
}

final class ChatScrollToBottomButtonSideTests: XCTestCase {
    func testStoredValueDefaultsToRight() {
        XCTAssertEqual(ChatScrollToBottomButtonSide.storedValue("left"), .left)
        XCTAssertEqual(ChatScrollToBottomButtonSide.storedValue("right"), .right)
        XCTAssertEqual(ChatScrollToBottomButtonSide.storedValue(""), .right)
        XCTAssertEqual(ChatScrollToBottomButtonSide.storedValue("center"), .right)
    }

    func testSideStaysPhysicalUnderRightToLeftChatLayout() {
        XCTAssertFalse(ChatScrollToBottomButtonSide.right.leads(in: .leftToRight))
        XCTAssertTrue(ChatScrollToBottomButtonSide.left.leads(in: .leftToRight))
        XCTAssertTrue(ChatScrollToBottomButtonSide.right.leads(in: .rightToLeft))
        XCTAssertFalse(ChatScrollToBottomButtonSide.left.leads(in: .rightToLeft))
    }
}
