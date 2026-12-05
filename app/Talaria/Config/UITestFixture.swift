#if DEBUG
import Foundation
import os
import UIKit
import TalariaKit

@MainActor
struct UITestFixtureEnvironment {
    nonisolated static let launchArgument = UITestFixtureLaunch.launchArgument
    nonisolated static let notificationOfferArgument = "--ui-test-notification-offer"
    nonisolated static let panelLoadingArgument = "--ui-test-panels-loading"
    nonisolated static let panelUnavailableArgument = "--ui-test-panels-unavailable"
    nonisolated static let approvalBypassArgument = "--ui-test-approval-bypass"
    /// Serves a transcript of very long bodies in the server's collapsed shape (TAL-456), the
    /// shape that ran the App out of memory before it rendered excerpts.
    nonisolated static let longBodiesArgument = "--ui-test-long-bodies"
    /// Range-paged rich history through the real chat and view model (TAL-1062).
    nonisolated static let historyPagingArgument = "--ui-test-history-paging"
    nonisolated static let historyTurnBoundaryArgument = "--ui-test-history-turn-boundary"
    nonisolated static let historyLatencyArgument = "--ui-test-history-latency"
    nonisolated static let holdHistoryPageArgument = "--ui-test-hold-history-page"
    nonisolated static let largeHistoryWindowArgument = "--ui-test-large-history-window"
    /// Serves a long pasted prompt the server marked `_collapsible` (TAL-452).
    nonisolated static let longPromptArgument = "--ui-test-long-prompt"
    /// Serves a reply with `diff`, `patch`, `log` and `text` code blocks (TAL-447).
    nonisolated static let diffBlocksArgument = "--ui-test-diff-blocks"
    nonisolated static let diagramPreviewsArgument = "--ui-test-diagram-previews"
    /// Serves a reply whose media references the server rewrote for display (TAL-186), and the media bytes.
    nonisolated static let transcriptMediaArgument = "--ui-test-transcript-media"
    /// Serves a transcript with automatic background wakeups in the server's `_background_update` shape (TAL-371).
    nonisolated static let backgroundUpdatesArgument = "--ui-test-background-updates"
    /// Serves a compacted chat whose reference card the server placed after its second row (TAL-560).
    nonisolated static let compactionRowArgument = "--ui-test-compaction-row"
    /// Serves the fixture chat as a branch of "Fixture Session 01", which opens with its own transcript (TAL-454).
    nonisolated static let branchedFromArgument = "--ui-test-branched-from"
    /// Serves auth status from a server that keeps sessions per person, with a signed-in person (TAL-48).
    nonisolated static let personIsolationArgument = "--ui-test-person-isolation"
    nonisolated static let terminalOwnerArgument = "--ui-test-terminal-owner"
    nonisolated static let terminalMemberArgument = "--ui-test-terminal-member"
    nonisolated static let terminalLegacyArgument = "--ui-test-terminal-legacy"
    /// Answers the chat's first transcript load, so the cache exists, then holds every reopen
    /// until the test releases it, so "Syncing messages" stays over the cached rows (TAL-436).
    nonisolated static let holdTranscriptReloadsArgument = "--ui-test-hold-transcript-reloads"
    nonisolated static let refuseHeldOwnerReactionArgument = "--ui-test-refuse-held-owner-reaction"
    /// Holds every `/api/sessions` read until the test releases it, so a relaunch shows what it
    /// painted from cache (TAL-437).
    nonisolated static let holdSessionListArgument = "--ui-test-hold-session-list"
    nonisolated static let failAttachmentUploadsArgument = "--ui-test-fail-attachment-uploads"
    nonisolated static let holdAttachmentUploadsArgument = "--ui-test-hold-attachment-uploads"
    /// Fails the first `/api/session/new` with a server error, so a UI test can see a new chat's
    /// composer report it and retry (TAL-636).
    nonisolated static let failFirstSessionCreationArgument = "--ui-test-fail-first-session-creation"
    nonisolated static let forkSessionArgument = "--ui-test-fork-session"
    nonisolated static let botChatArgument = "--ui-test-bot-chat"
    nonisolated static let holdBotChatProfileSwitchArgument = "--ui-test-hold-bot-chat-profile-switch"
    /// Holds a deep link's read of the fork chat until the test releases it, so the chat swaps in from a reply that
    /// lands after its request, as on a real network (TAL-2384).
    nonisolated static let holdDeepLinkedForkArgument = "--ui-test-hold-deep-linked-fork"
    /// Holds the fork chat's transcript reads until the test releases them, apart from the deep link's lookup, so a
    /// cold launch shows the linked chat before its first transcript arrives (TAL-2564).
    nonisolated static let holdForkTranscriptArgument = "--ui-test-hold-fork-transcript"
    nonisolated static let holdSessionRemovalArgument = "--ui-test-hold-session-removal"
    nonisolated static let refuseSessionRemovalArgument = "--ui-test-refuse-session-removal"
    /// Keeps a chat archive's Undo offered for the whole test, so the five-second expiry cannot run
    /// out while a slow runner snapshots the list before tapping Undo (TAL-650). TalariaKit's
    /// `SessionListArchiveUndoTests` covers the expiry itself.
    nonisolated static let holdArchiveUndoArgument = "--ui-test-hold-archive-undo"
    /// Serves the fixture chat with the Agent's notices for the session (TAL-831).
    nonisolated static let sessionNoticesArgument = "--ui-test-session-notices"
    /// Serves the fixture chat with a standing `/goal` parked on CI for ten minutes (TAL-833).
    nonisolated static let goalArgument = "--ui-test-goal"
    /// Serves the fixture chat's workspace as a clean git repository, so the chat shows its Git menu (TAL-1528).
    nonisolated static let gitRepositoryArgument = "--ui-test-git-repository"
    /// Opens the Chats list with its update notifications sheet up.
    nonisolated static let updateNotificationsArgument = "--ui-test-update-notifications"
    nonisolated static let serverUpdatesArgument = "--ui-test-server-updates"
    /// Reports the Agent's session storage as corrupt on `/api/sessions` (TAL-830).
    nonisolated static let corruptAgentStorageArgument = "--ui-test-corrupt-agent-storage"
    nonisolated static let corruptAgentStorageReason = "Agent session storage (state.db) is damaged: database disk image is malformed."
    /// Serves Tasks with an unwritable cron store, a recovered job's last failure and a job another process runs (TAL-835).
    nonisolated static let unwritableCronStoreArgument = "--ui-test-unwritable-cron-store"
    nonisolated static let cronResponseWrappingArgument = "--ui-test-cron-response-wrapping"
    nonisolated static let cronCompletionNotificationsArgument = "--ui-test-cron-completion-notifications"
    /// Lists two running chats and one waiting on an approval ahead of the idle ones, as the server orders them (TAL-1460).
    nonisolated static let runMonitorArgument = "--ui-test-run-monitor"
    /// Reports the hinge partly open to the Chats list, which no simulator pose produces on the Duo's outer display
    /// (TAL-1460); the list then reads no hinge API.
    nonisolated static let tentHingeArgument = "--ui-test-tent-hinge"
    /// TAL-1470: the chat stream ends its turn with a reply, so Ask Talaria run from Shortcuts has one to speak.
    nonisolated static let askReplyArgument = "--ui-test-ask-reply"
    /// Holds `/api/chat/cancel` until the test releases it, so a test sees a stop before the server answers (TAL-1460).
    nonisolated static let holdChatCancelArgument = "--ui-test-hold-chat-cancel"
    /// Opens the fixture session through the deep-link route at launch, as `simctl openurl` would without the system's
    /// confirmation prompt (TAL-1412's `scripts/benchmark-display-phases`).
    nonisolated static let openSessionArgument = "--ui-test-open-session"
    nonisolated static let sessionFindArgument = "--ui-test-session-find"
    nonisolated static let sessionFindLongAnswerArgument = "--ui-test-session-find-long-answer"
    /// TAL-70: a password server that answers every API read with 401 until `/api/auth/login` gets `fixturePassword`.
    nonisolated static let authRequiredArgument = "--ui-test-auth-required"
    nonisolated static let fixturePassword = "fixture-password"

    /// The fixture's response-cache directory, emptied once per launch.
    nonisolated static let responseCacheRoot: URL? = {
        guard ProcessInfo.processInfo.arguments.contains(launchArgument) else { return nil }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("ui-test-response-cache", isDirectory: true)
        try? FileManager.default.removeItem(at: root)
        return root
    }()
    nonisolated static var hasLongBodies: Bool {
        ProcessInfo.processInfo.arguments.contains(longBodiesArgument)
    }
    nonisolated static var hasLongPrompt: Bool {
        ProcessInfo.processInfo.arguments.contains(longPromptArgument)
    }
    nonisolated static var hasDiffBlocks: Bool {
        ProcessInfo.processInfo.arguments.contains(diffBlocksArgument)
    }
    nonisolated static var hasTranscriptMedia: Bool {
        ProcessInfo.processInfo.arguments.contains(transcriptMediaArgument)
    }
    nonisolated static var hasBackgroundUpdates: Bool {
        ProcessInfo.processInfo.arguments.contains(backgroundUpdatesArgument)
    }
    nonisolated static var hasCompactionRow: Bool {
        ProcessInfo.processInfo.arguments.contains(compactionRowArgument)
    }
    nonisolated static var hasBranchedFrom: Bool {
        ProcessInfo.processInfo.arguments.contains(branchedFromArgument)
    }
    /// TAL-1458: the fixture session's last file call named a companion file, which the session detail reports.
    nonisolated static let companionFocusArgument = "--ui-test-companion-focus"
    nonisolated static var hasCompanionFocus: Bool {
        ProcessInfo.processInfo.arguments.contains(companionFocusArgument)
    }
    /// TAL-1478: the fixture chat holds a settled turn with a clipped tool row and two changed files in a dirty repository.
    nonisolated static let companionTurnArgument = "--ui-test-companion-turn"
    nonisolated static var hasCompanionTurn: Bool {
        ProcessInfo.processInfo.arguments.contains(companionTurnArgument)
    }
    nonisolated static var hasSessionNotices: Bool {
        ProcessInfo.processInfo.arguments.contains(sessionNoticesArgument)
    }
    /// The fixture's memory warning, longer than a notice chip's two-line preview at 390 pt (TAL-1016).
    nonisolated static let sessionNoticeWarning = "Memory provider 'honcho' could not be loaded, so memory is off for this "
        + "session. Install its plugin with hermes plugins install honcho, then restart the gateway to turn memory back on."
    /// The Agent's notices the fixture serves: a memory warning, then a credit band (TAL-831).
    nonisolated static func sessionNotices(clearingWarning: Bool = false) -> [[String: Any]] {
        let warning: [String: Any] = ["key": "startup-warning.fixture", "level": "warn", "text": sessionNoticeWarning, "expires_at": NSNull()]
        let band: [String: Any] = ["key": "credits.usage_band", "level": "info", "text": "You've used 90% of your credits.", "expires_at": NSNull()]
        return clearingWarning ? [band] : [warning, band]
    }
    nonisolated static var forcesTentHinge: Bool {
        ProcessInfo.processInfo.arguments.contains(launchArgument) && ProcessInfo.processInfo.arguments.contains(tentHingeArgument)
    }
    nonisolated static var hasUnwritableCronStore: Bool {
        ProcessInfo.processInfo.arguments.contains(unwritableCronStoreArgument)
    }
    nonisolated static let serverURL = UITestFixtureLaunch.serverURL
    nonisolated static let secondServerURL = UITestFixtureLaunch.secondServerURL

    let authManager: AuthManager
    let client: APIClient
    let draftStore: ChatDraftStore

    /// `configured: false` starts with an empty keychain, so the App opens on onboarding (TAL-70).
    static func make(configured: Bool = true) -> UITestFixtureEnvironment {
        let chatScenario = UITestChatScenario.current
        var initialDrafts: [ChatDraftKey: ChatDraft] = [:]
        let fixtureSessionDraft = ChatDraftKey.session(server: serverURL, sessionID: UITestFixtureURLProtocol.sessionID)
        if chatScenario == .clarification || chatScenario == .batchClarification || chatScenario == .skillSecret || chatScenario == .connection {
            UITestChatFixtureState.shared.startChat()
            initialDrafts[fixtureSessionDraft] = ChatDraft(text: "Ordinary fixture draft")
        }
        // Theme is a standard-defaults preference a test can change, so every fixture
        // launch starts from the same appearance even if a previous run left it switched.
        UserDefaults.standard.set(AppTheme.system.rawValue, forKey: AppTheme.storageKey)
        // The alternate app icon is system-level state that outlives the app's own storage,
        // so clear it too: the icon picker must always start from the primary icon.
        if UIApplication.shared.alternateIconName != nil {
            UIApplication.shared.setAlternateIconName(nil)
        }
        // The chat toolbar's Files and Git controls are hideable in Settings, so every launch shows both.
        UserDefaults.standard.set(true, forKey: SectionVisibilitySettings.chatFilesKey)
        UserDefaults.standard.set(true, forKey: SectionVisibilitySettings.chatGitKey)
        UserDefaults.standard.set(SectionVisibilitySettings.defaultShowsSidebarFeedbackButton,
                                  forKey: SectionVisibilitySettings.sidebarFeedbackKey)
        // Tests reach the composer's controls through its strip, so every launch starts with it shown.
        UserDefaults.standard.set(true, forKey: ComposerVisibilitySettings.controlStripKey)
        UserDefaults.standard.set(
            StreamingSendBehavior.steer.rawValue,
            forKey: StreamingSendBehavior.storageKey
        )
        UserDefaults.standard.set(ComposerSendKey.defaultValue.rawValue, forKey: ComposerSendKey.storageKey)
        UserDefaults.standard.set(
            ComposerSTTProviderPreference.defaultValue.rawValue,
            forKey: ComposerSTTProviderPreference.storageKey
        )
        UserDefaults.standard.set(chatScenario == nil, forKey: StreamedTextAnimationSettings.isEnabledKey)
        UserDefaults.standard.set(true, forKey: ChatTranscriptDisplaySettings.showsThinkingAndToolCardsKey)
        UserDefaults.standard.set(
            chatScenario != nil,
            forKey: ChatTranscriptDisplaySettings.thinkingCardsStartExpandedKey
        )
        // Insights and the quota poll both persist across launches; a reused simulator
        // would otherwise replay one journey's analytics into the next one's empty or
        // error state.
        UserDefaults.standard.removeObject(forKey: InsightsResponseCache.storageKey)
        // The quota widget snapshot lives in the shared app group and is restored into the
        // provider view model at init, so a previous journey's sources would otherwise
        // reappear as "removed" rows in a fixture that reports none.
        _ = ProviderQuotaWidgetSnapshotStore().clear()
        UserDefaults.standard.set(
            ProviderQuotaRefreshInterval.defaultValue.rawValue,
            forKey: ProviderQuotaRefreshInterval.storageKey
        )

        // Response Complete Alerts start off and unasked, so a journey turns them on in Settings.
        UserDefaults.standard.set(false, forKey: ResponseCompletionNotifications.isEnabledKey)
        UserDefaults.standard.removeObject(forKey: ResponseCompletionNotifications.hasRequestedPermissionKey)
        let arguments = ProcessInfo.processInfo.arguments
        let offersNotifications = arguments.contains(notificationOfferArgument)
            || arguments.contains(UITestFixtureLaunch.relayNotificationOfferArgument)
        UserDefaults.standard.set(!offersNotifications, forKey: NotificationOffer.hasOfferedKey)
        if offersNotifications {
            for key in [ApprovalNotifications.isEnabledKey, TalariaRelayNotifications.isEnabledKey,
                        TalariaRelayNotifications.updateAvailableAlertsEnabledKey,
                        TalariaRelayNotifications.unconfirmedUpdateAvailableAlertsKey] {
                UserDefaults.standard.removeObject(forKey: key)
            }
        }
        // The scheduled and webhook groups start collapsed and the Tasks sections open, as on a fresh install, rather
        // than as an earlier test left them on this simulator.
        UserDefaults.standard.removeObject(forKey: SessionSidebarDisclosureSettings.scheduledSessionsAreExpandedKey)
        UserDefaults.standard.removeObject(forKey: SessionSidebarDisclosureSettings.webhookSessionsAreExpandedKey)
        UserDefaults.standard.removeObject(forKey: TaskSidebarDisclosureSettings.recentCompletionsAreExpandedKey)
        UserDefaults.standard.removeObject(forKey: TaskSidebarDisclosureSettings.scheduledJobsAreExpandedKey)

        let keychain = UITestFixtureKeychainStore(serverURL: configured ? serverURL : nil)
        let defaultsName = "dev.kil.talaria.ui-test-fixture"
        let defaults = UserDefaults(suiteName: defaultsName)!
        defaults.removePersistentDomain(forName: defaultsName)
        CustomHeaderStore.shared.replace(with: [])
        let client = APIClient(baseURL: serverURL)
        // Ask Talaria reads the real Keychain, which the fixture leaves empty; it asks the fixture server instead.
        AskTalariaIntent.makeAskSession = {
            AskSession(client: client, memory: AskSession.Memory(serverID: serverURL.absoluteString, defaults: defaults)) { SSEClient() }
        }
        // So do the App Intents profile pickers, such as the New Chat widget's (TAL-50).
        ProfileEntityProvider.makeClient = { client }
        // And Siri's activity status and approvals (TAL-2233).
        TalariaStatusIntent.makeClient = { client }
        // Live Activity answers likewise go to the fixture server (TAL-1463).
        LiveActivityApprovalResponder.shared = LiveActivityApprovalResponder(
            makeClient: { _ in client }, activeServer: { serverURL.absoluteString }, appLock: .shared, display: .system
        )
        let authManager = AuthManager(
            keychain: keychain,
            // The fixture server keeps the shared client every other screen uses; another server gets its own (TAL-70).
            clientFactory: { $0 == serverURL ? client : APIClient(baseURL: $0) },
            probeClientFactory: { url, headers, cookies in
                APIClient(baseURL: url, cookieStorage: cookies, customHeaderProvider: { headers })
            },
            headerStore: .shared,
            cookieStorage: URLSessionConfiguration.ephemeral.httpCookieStorage!,
            profileEntityCache: ProfileEntityCache(defaults: nil),
            serverRegistry: ServerRegistry(keychain: keychain, identityDefaults: defaults)
        )
        return UITestFixtureEnvironment(
            authManager: authManager,
            client: client,
            draftStore: ChatDraftStore(persistence: UITestFixtureDraftPersistence(drafts: initialDrafts))
        )
    }
}

/// Responses held until the test calls `release()`, so a loading state stays up however long a slow runner takes
/// to find it (TAL-401). A release answers only the loads held when it lands and is never banked for a later one, so
/// one test can hold several screens' loads in turn (TAL-402).
final class UITestFixtureHold: @unchecked Sendable {
    static let shared = UITestFixtureHold()

    private let lock = NSLock()
    private var held: [() -> Void] = []
    private var requests: [URLRequest] = []

    func hold(request: URLRequest? = nil, _ send: @escaping () -> Void) {
        lock.withLock {
            held.append(send)
            if let request { requests.append(request) }
        }
    }

    var pendingCount: Int { lock.withLock { held.count } }
    var pendingRequests: [URLRequest] { lock.withLock { requests } }

    /// Sends every held load.
    func release() {
        let loads = lock.withLock {
            defer {
                held = []
                requests = []
            }
            return held
        }
        loads.forEach { $0() }
    }
}

private final class UITestFixtureKeychainStore: KeychainStoring {
    private let lock = NSLock()
    private var values: [String: String]

    init(serverURL: URL?) {
        values = serverURL.map { [KeychainStore.Key.serverURL.rawValue: $0.absoluteString] } ?? [:]
    }

    func save(_ value: String, forKey key: KeychainStore.Key) throws {
        lock.withLock { values[key.rawValue] = value }
    }

    func load(_ key: KeychainStore.Key) throws -> String? {
        lock.withLock { values[key.rawValue] }
    }

    func delete(_ key: KeychainStore.Key) throws {
        _ = lock.withLock { values.removeValue(forKey: key.rawValue) }
    }

    func save(_ value: String, forKey key: KeychainStore.Key, scope: String) throws {
        lock.withLock { values[KeychainStore.scopedKey(key, scope: scope)] = value }
    }

    func load(_ key: KeychainStore.Key, scope: String) throws -> String? {
        lock.withLock { values[KeychainStore.scopedKey(key, scope: scope)] }
    }

    func delete(_ key: KeychainStore.Key, scope: String) throws {
        _ = lock.withLock { values.removeValue(forKey: KeychainStore.scopedKey(key, scope: scope)) }
    }
}

private actor UITestFixtureDraftPersistence: ChatDraftPersisting {
    private var drafts: [ChatDraftKey: ChatDraft]

    init(drafts: [ChatDraftKey: ChatDraft] = [:]) {
        self.drafts = drafts
    }

    func load() async -> [ChatDraftKey: ChatDraft] {
        drafts
    }

    func write(_ drafts: [ChatDraftKey: ChatDraft]) async throws {
        self.drafts = drafts
    }
}

private enum UITestChatScenario: String, CaseIterable {
    case batchClarification = "--ui-test-chat-batch-clarification"
    case clarification = "--ui-test-chat-clarification"
    case full = "--ui-test-chat-full"
    case controls = "--ui-test-chat-controls"
    /// TAL-426: a pending steer from another device, with the server's Send now, Edit and Cancel.
    case pendingSteers = "--ui-test-chat-pending-steers"
    /// TAL-1046: a running turn whose skill asks for its missing secret through the masked vault prompt.
    case skillSecret = "--ui-test-chat-skill-secret"
    /// TAL-1321: a running turn that waits on a connection operation, answered through the operation's own route.
    case connection = "--ui-test-chat-connection"
    /// TAL-1458: a run that writes one companion fixture file per step the test releases.
    case companion = "--ui-test-chat-companion"
    /// TAL-1474: Talk mode's walkthrough, spoken by `UITestScriptedTalkCapture`.
    case talk = "--ui-test-chat-talk"

    static var current: Self? {
        let arguments = ProcessInfo.processInfo.arguments
        return allCases.first { arguments.contains($0.rawValue) }
    }
}

private final class UITestChatFixtureState: @unchecked Sendable {
    static let shared = UITestChatFixtureState()

    private let condition = NSCondition()
    private var started = false
    private var settled = false
    private var approvalAnswered = false
    private var clarificationAnswered = false
    private var clarificationAnswers: [String: Any] = [:]
    private var steerID: String?
    private var withdrawnSteerID: String?
    private var cancelled = false
    private var companionStep = 0

    /// A fresh launch's state, for hosted tests that start the fixture once per test (TAL-856).
    func reset() {
        condition.lock()
        started = false
        settled = false
        approvalAnswered = false
        clarificationAnswered = false
        clarificationAnswers = [:]
        steerID = nil
        withdrawnSteerID = nil
        cancelled = false
        companionStep = 0
        condition.broadcast()
        condition.unlock()
    }

    func advanceCompanion() {
        condition.lock()
        companionStep += 1
        condition.broadcast()
        condition.unlock()
    }

    func startChat() {
        condition.lock()
        started = true
        condition.broadcast()
        condition.unlock()
    }

    func settle() {
        condition.lock()
        settled = true
        condition.broadcast()
        condition.unlock()
    }

    func answerApproval() {
        condition.lock()
        approvalAnswered = true
        condition.broadcast()
        condition.unlock()
    }

    func answerClarification(_ answers: [String: Any]) {
        condition.lock()
        clarificationAnswered = true
        clarificationAnswers = answers
        condition.broadcast()
        condition.unlock()
    }

    func receivedClarificationAnswers() -> [String: Any] {
        condition.lock()
        defer { condition.unlock() }
        return clarificationAnswers
    }

    func acceptSteer(id: String?) {
        condition.lock()
        steerID = id
        condition.broadcast()
        condition.unlock()
    }

    func withdrawSteer(id: String?) {
        condition.lock()
        withdrawnSteerID = id
        condition.broadcast()
        condition.unlock()
    }

    func cancel() {
        condition.lock()
        cancelled = true
        settled = true
        condition.broadcast()
        condition.unlock()
    }

    func snapshot() -> (
        started: Bool,
        settled: Bool,
        approvalAnswered: Bool,
        clarificationAnswered: Bool,
        steerID: String?,
        cancelled: Bool
    ) {
        condition.lock()
        defer { condition.unlock() }
        return (started, settled, approvalAnswered, clarificationAnswered, steerID, cancelled)
    }

    /// Waits for `predicate`, calling `heartbeat` every few seconds meanwhile. The server's stream heartbeats while
    /// a run waits; without one the App's stall watchdog shows "Checking stream" after 12 s and reconnects at 18 s,
    /// moving the controls a test is about to tap (TAL-666).
    func wait(until predicate: @escaping (UITestChatFixtureState) -> Bool, stopped: () -> Bool, heartbeat: () -> Void) {
        condition.lock()
        while !predicate(self), !stopped() {
            if !condition.wait(until: Date().addingTimeInterval(3)) {
                condition.unlock()
                heartbeat()
                condition.lock()
            }
        }
        condition.unlock()
    }

    func steerWithdrawnIDSnapshot() -> String? {
        condition.lock()
        defer { condition.unlock() }
        return withdrawnSteerID
    }

    func wakeWaiters() {
        condition.lock()
        condition.broadcast()
        condition.unlock()
    }

    fileprivate var approvalWasAnswered: Bool { approvalAnswered }
    fileprivate var clarificationWasAnswered: Bool { clarificationAnswered }
    fileprivate var acceptedSteerID: String? { steerID }
    fileprivate var steerWithdrawnID: String? { withdrawnSteerID }
    fileprivate var wasCancelled: Bool { cancelled }
    fileprivate var companionStepsReleased: Int { companionStep }
}

final class UITestFixtureURLProtocol: URLProtocol {
    static let forkSessionID = "ui-fixture-fresh-fork"
    static let sessionID = "ui-fixture-session"
    /// The full chat's approval as Relay names it (TAL-1463).
    static let approvalHeadID = "ui-fixture-approval-head"
    static let sessionTitle = "UI Fixture Session"
    /// The second server's one chat (TAL-70).
    static let secondServerSessionID = "ui-fixture-second-server-session"
    static let secondServerSessionTitle = "Second Server Session"
    private static let recoveryState = NSLock()
    nonisolated(unsafe) private static var approvalBypassOverride: Bool?
    /// The session's toolsets as the fixture saved them (TAL-631); nil is the profile's defaults.
    private static let sessionToolsets = OSAllocatedUnfairLock<[String]?>(initialState: nil)
    private static let renamedSessions = OSAllocatedUnfairLock(initialState: [String: String]())
    private static let profileState = OSAllocatedUnfairLock(initialState: (rows: [[String: JSONValue]](), active: "fixture-profile"))
    static var activeFixtureProfile: String { profileState.withLock { $0.active } }
    private static let serverSettings = OSAllocatedUnfairLock(initialState: [String: JSONValue]())
    private static let speechVoice = OSAllocatedUnfairLock(initialState: FixtureSpeechVoice())
    private static let serverUpdate = OSAllocatedUnfairLock<FixtureServerUpdate?>(initialState: nil)
    /// The component a finished synthetic update installed, which the update check and Settings then report current.
    private static var installedServerUpdate: String? { serverUpdate.withLock { $0?.stage == .finished ? $0?.target : nil } }
    private static let modelPreferences = OSAllocatedUnfairLock(initialState: (favorites: ["fixture-provider": Set(["fixture-model"])], hidden: [String: Set<String>]()))
    private static let auxiliarySelections = OSAllocatedUnfairLock(initialState: [String: (model: String?, provider: String?, effort: String?, writesReasoning: Bool)]())
    private static let reasoningDefaults = OSAllocatedUnfairLock(initialState: (effort: "medium", thinking: true))
    nonisolated(unsafe) private static var transcriptReads = 0
    nonisolated(unsafe) private static var archivedSessionIDs: Set<String> = []
    nonisolated(unsafe) private static var deletedSessionIDs: Set<String> = []
    nonisolated(unsafe) private static var cancelledMonitorStreamIDs: Set<String> = []
    /// The `--ui-test-run-monitor` rows: running, running, waiting on an approval.
    static let monitorSessionTitles = ["Fixture Session 01", "Fixture Session 02", "Fixture Session 03"]
    private static let monitorStreamPrefix = "ui-fixture-monitor-stream-"
    static func monitorStreamID(_ index: Int) -> String { monitorStreamPrefix + String(index) }
    private static let chatStreamID = "ui-fixture-stream"
    static let pendingSteerID = "steer-ui-fixture-web"
    static let pendingSteerText = "Check the backup logs too"
    private static let chatState = UITestChatFixtureState.shared
    private let lifecycleLock = NSLock()
    private var stopped = false
    /// Bumped by each hosted test's reset: a load an earlier test started counts as stopped, so its scripted stream
    /// ends instead of answering the next test's scenario (TAL-856).
    private static let generation = OSAllocatedUnfairLock(initialState: 0)
    private static let generationHeader = "X-UI-Fixture-Generation"
    private let startedGeneration = UITestFixtureURLProtocol.generation.withLock { $0 }

    /// What the next `/api/sessions` answers send instead of the list, in order (TAL-1195).
    enum SessionListFailure: Sendable {
        case transport(URLError.Code)
        case status(Int)
    }
    static let sessionListFailures = OSAllocatedUnfairLock<[SessionListFailure]>(initialState: [])
    /// Every path the fixture has answered since the hosted test's reset, in order.
    static let answeredPaths = OSAllocatedUnfairLock<[String]>(initialState: [])
    /// The source of every single-account quota read since the hosted test's reset, in order.
    static let targetedQuotaReads = OSAllocatedUnfairLock<[String]>(initialState: [])
    /// Session identities used by hosted file-browser action checks.
    static let targetedDirectoryReads = OSAllocatedUnfairLock<[String]>(initialState: [])

    /// Puts the fixture's per-launch server state back to a fresh launch's, for hosted tests that start the fixture in
    /// process once per test (TAL-856).
    static func resetForHostedTest() {
        cancelOpenLoads()
        approvalBypassOverride = nil
        sessionToolsets.withLock { $0 = nil }
        renamedSessions.withLock { $0.removeAll() }
        reasoningDefaults.withLock { $0 = ("medium", true) }
        auxiliarySelections.withLock { $0 = [:] }
        fallbackCheck.withLock { $0 = nil }
        modelPreferences.withLock { $0 = (["fixture-provider": Set(["fixture-model"])], [:]) }
        serverSettings.withLock { $0 = [:] }
        speechVoice.withLock { $0 = FixtureSpeechVoice() }
        serverUpdate.withLock { $0 = nil }
        profileState.withLock { $0 = ([], "fixture-profile") }
        sessionListFailures.withLock { $0 = [] }
        answeredPaths.withLock { $0 = [] }
        targetedDirectoryReads.withLock { $0 = [] }
        cronResponseWrapping.withLock { $0 = false }
        cronCompletionReads.withLock { $0.removeAll() }
        targetedQuotaReads.withLock { $0 = [] }
        transcriptReads = 0
        isSignedIn.withLock { $0 = false }
        archivedSessionIDs = []
        deletedSessionIDs = []
        cancelledMonitorStreamIDs = []
        backgroundDismissed.withLock { $0 = false }
        backgroundDelegationStatus.withLock { $0 = nil }
        sessionDetail.withLock { $0 = nil }
        anchorScenePage.withLock { $0 = nil }
        anchorScenePageStatus.withLock { $0 = 200 }
        ownerSettledAdmissions.withLock { $0 = [] }
        ownerWorkStopped.withLock { $0 = [] }
        ownerWorkControls.withLock { $0 = [] }
        ownerWorkUnavailable.withLock { $0 = false }
        nativeNoticePhase.withLock { $0 = 0 }
        nativeNoticeStreams.withLock { $0.removeAll() }
        sessionCreationFailureLock.withLock {
            didFailSessionCreation = false
            initialUploadAttempts = 0
        }
        chatState.reset()
    }

    /// Loads admitted under the current generation that have not ended (TAL-1097).
    private static let openLoads = OSAllocatedUnfairLock<[ObjectIdentifier: UITestFixtureURLProtocol]>(uncheckedState: [:])
    static var openLoadCount: Int { openLoads.withLockUnchecked { $0.count } }
    static var hasOpenHistoryPage: Bool {
        openLoads.withLockUnchecked { $0.values.contains { $0.request.url.map(isHistoryPage) == true } }
    }

    private static func isHistoryPage(_ url: URL) -> Bool {
        url.path == "/api/session" &&
            URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.contains { $0.name == "msg_before" } == true
    }

    /// Stops admitting the outgoing hosted test's loads and fails every one still open with a cancellation, held loads
    /// and streams included: a held load answers only a release and a stream outlives its test, so the work awaiting
    /// them would otherwise never end (TAL-1097).
    static func cancelOpenLoads() {
        let loads = openLoads.withLockUnchecked { loads in
            defer { loads = [:] }
            generation.withLock { $0 += 1 }
            return Array(loads.values)
        }
        // Shared API sessions carry the generation they were built under (TAL-847).
        UITestURLSessionHook.resetSharedSessions()
        chatState.wakeWaiters()
        for load in loads { load.client?.urlProtocol(load, didFailWithError: URLError(.cancelled)) }
    }

    static func configure(_ configuration: URLSessionConfiguration) {
        guard ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.launchArgument) else { return }
        configuration.protocolClasses = [Self.self]
            + (configuration.protocolClasses ?? []).filter { $0 != Self.self }
        // A session remembers the hosted test it was made in, so a screen an earlier test left running cannot reach the
        // next test's scenario (TAL-856).
        var headers = configuration.httpAdditionalHeaders ?? [:]
        headers[generationHeader] = String(generation.withLock { $0 })
        configuration.httpAdditionalHeaders = headers
        // A held load waits for the test's release, not for URLSession's 60 s default: XCTest's own wait for the App to
        // go idle blocked a hosted test for 58 s, and the held Git status read failed before its release (TAL-672).
        configuration.timeoutIntervalForRequest = .infinity
    }

    override class func canInit(with request: URLRequest) -> Bool {
        [UITestFixtureEnvironment.serverURL.host, UITestFixtureEnvironment.secondServerURL.host].contains(request.url?.host)
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    private static let sessionRemovalPaths = ["/api/session/archive", "/api/session/delete"]

    override func startLoading() {
        guard let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let made = request.value(forHTTPHeaderField: Self.generationHeader)
        // Admitted under the same lock a teardown's cancellation takes, so no load starts after it unseen.
        let admitted = Self.openLoads.withLockUnchecked { loads in
            guard made == nil || made == String(Self.generation.withLock { $0 }) else { return false }
            loads[ObjectIdentifier(self)] = self
            return true
        }
        guard admitted else {
            client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
            return
        }

        if url.path == "/api/session/stream" {
            startNativeNoticeStream(url: url)
            return
        }

        if UITestChatScenario.current != nil, url.path == "/api/chat/stream" {
            startScriptedChatStream(url: url)
            return
        }

        let holdsSessionList = url.path == "/api/sessions"
            && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.holdSessionListArgument)
        let holdsUpload = url.path == "/api/upload"
            && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.holdAttachmentUploadsArgument)
        let holdsSteer = url.path == "/api/chat/steer"
            && ProcessInfo.processInfo.arguments.contains("--ui-test-hold-steer")
        let holdsStart = url.path == "/api/chat/start"
            && ProcessInfo.processInfo.arguments.contains("--ui-test-hold-chat-start")
        let holdsAnchorScene = url.path == "/api/session/anchor-scene"
            && ProcessInfo.processInfo.arguments.contains("--ui-test-hold-anchor-scene")
        let holdsCancel = url.path == "/api/chat/cancel"
            && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.holdChatCancelArgument)
        let holdsRelayRevocation = url.path == "/v1/publisher-keys"
            && ProcessInfo.processInfo.arguments.contains("--ui-test-hold-relay-revocation")
        let holdsSessionRemoval = Self.sessionRemovalPaths.contains(url.path)
            && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.holdSessionRemovalArgument)
        let holdsPanel = Self.isFullWidthPanelLoad(url) && Self.panelScenario == UITestFixtureEnvironment.panelLoadingArgument
        let holdsBotChatProfileSwitch = url.path == "/api/profile/switch"
            && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.holdBotChatProfileSwitchArgument)
        let holdsDeepLinkedFork = url.path == "/api/session"
            && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.holdDeepLinkedForkArgument)
            && URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems.map {
                $0.contains(URLQueryItem(name: "session_id", value: Self.forkSessionID)) && $0.contains(URLQueryItem(name: "messages", value: "0"))
            } == true
        let holdsForkTranscript = url.path == "/api/session"
            && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.holdForkTranscriptArgument)
            && URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems.map {
                $0.contains(URLQueryItem(name: "session_id", value: Self.forkSessionID)) && !$0.contains(URLQueryItem(name: "messages", value: "0"))
            } == true
        let isHistoryPage = Self.isHistoryPage(url)
        let holdsHistoryPage = isHistoryPage && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.holdHistoryPageArgument)
        if Self.holdsTranscriptReload(for: url) || holdsSessionList || holdsUpload || holdsSteer || holdsStart || holdsCancel || holdsPanel || holdsSessionRemoval
            || holdsAnchorScene || holdsDeepLinkedFork || holdsForkTranscript || holdsRelayRevocation || holdsBotChatProfileSwitch || holdsHistoryPage
            || Self.refusesHeldOwnerReaction(url)
            || (ProcessInfo.processInfo.arguments.contains(Self.holdOwnerReasoningArgument) && Self.ownerReasoningRequest(request)) {
            UITestFixtureHold.shared.hold(request: request) { [weak self] in
                guard let self, !self.isStopped else { return }
                self.sendResponse(for: url)
            }
            return
        }

        if isHistoryPage, ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.historyLatencyArgument) {
            let stub = OSAllocatedUnfairLock(uncheckedState: self)
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(150)) {
                let stub = stub.withLockUnchecked { $0 }
                guard !stub.isStopped else { return }
                stub.sendResponse(for: url)
            }
            return
        }
        sendResponse(for: url)
    }

    private static var panelScenario: String? {
        ProcessInfo.processInfo.arguments.first {
            [UITestFixtureEnvironment.panelLoadingArgument, UITestFixtureEnvironment.panelUnavailableArgument].contains($0)
        }
    }

    private static func isFullWidthPanelLoad(_ url: URL) -> Bool {
        url.path == "/api/insights" || url.path == "/api/kanban/config"
    }

    private static func holdsTranscriptReload(for url: URL) -> Bool {
        guard url.path == "/api/session",
              ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.holdTranscriptReloadsArgument)
        else { return false }
        return recoveryState.withLock {
            transcriptReads += 1
            return transcriptReads > 1
        }
    }

    private static func refusesHeldOwnerReaction(_ url: URL) -> Bool {
        url.path == "/api/chat/owner-action"
            && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.refuseHeldOwnerReactionArgument)
    }

    private func sendResponse(for url: URL) {
        Self.answeredPaths.withLock { $0.append(url.path) }
        if url.path == "/api/list", let sessionID = URLComponents(url: url, resolvingAgainstBaseURL: false)?
            .queryItems?.first(where: { $0.name == "session_id" })?.value {
            Self.targetedDirectoryReads.withLock { $0.append(sessionID) }
        }
        let avatar = url.path == "/api/profile/avatar"
        let talkWakeupSpeech = url.path == "/api/sessions/\(Self.sessionID)/speech" && url.query == "turn=fixture-spoken-wakeup"
        let contentType = if avatar {
            "image/png"
        } else if talkWakeupSpeech {
            "audio/wav"
        } else if url.path == "/api/tts", UITestTalkFixture.isActive {
            "audio/wav"
        } else if url.path.hasSuffix("/stream") {
            "text/event-stream"
        } else {
            "application/json"
        }
        let listFailure = url.path == "/api/sessions"
            ? Self.sessionListFailures.withLock { $0.isEmpty ? nil : $0.removeFirst() }
            : nil
        if case .transport(let code) = listFailure {
            client?.urlProtocol(self, didFailWithError: URLError(code))
            return
        }
        let refusesRemoval = Self.sessionRemovalPaths.contains(url.path)
            && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.refuseSessionRemovalArgument)
        let refusesWorkspace = url.path == "/api/session/update"
            && ProcessInfo.processInfo.arguments.contains("--ui-test-refuse-workspace-update")
        let refusesLogs = url.path == "/api/logs"
            && ProcessInfo.processInfo.arguments.contains("--ui-test-refuse-first-logs")
            && Self.answeredPaths.withLock { $0.filter { $0 == "/api/logs" }.count == 1 }
        let refusesSignIn = Self.refusesSignIn(request)
        let refusesTerminal = url.path.hasPrefix("/api/terminal/")
            && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.terminalMemberArgument)
        let refusesReaction = Self.refusesHeldOwnerReaction(url)
        let statusCode: Int
        if refusesSignIn { statusCode = 401 }
        else if refusesTerminal { statusCode = 403 }
        else if avatar, url.query != "name=fixture-work" { statusCode = 404 }
        else if case .status(let code) = listFailure { statusCode = code }
        else if Self.isFullWidthPanelLoad(url), Self.panelScenario == UITestFixtureEnvironment.panelUnavailableArgument { statusCode = 503 }
        else if refusesLogs { statusCode = 403 }
        else if refusesRemoval || refusesReaction || UITestTalkFixture.refusesSpeechStream(url) { statusCode = 409 }
        else if refusesWorkspace { statusCode = 400 }
        else if Self.refusesOwnerReasoning(request) { statusCode = 409 }
        else if url.path == "/api/toolsets/defaults" { statusCode = 404 }
        else if url.path == "/api/session/anchor-scene" { statusCode = Self.anchorScenePageStatus.withLock { $0 } }
        else if Self.failsInitialUpload(url) { statusCode = 500 }
        else if Self.failsSessionCreation(url) {
            statusCode = ProcessInfo.processInfo.arguments.contains("--ui-test-refuse-first-session-creation") ? 409 : 500
        } else { statusCode = 200 }
        let response = HTTPURLResponse(
            url: url,
            statusCode: statusCode,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": contentType]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if UITestChatScenario.current != nil,
           url.path == "/api/approval/stream" || url.path == "/api/clarify/stream" {
            client?.urlProtocol(self, didLoad: Data(": fixture heartbeat\n\n".utf8))
            return
        }
        if talkWakeupSpeech, !refusesSignIn {
            client?.urlProtocol(self, didLoad: Self.talkReplyAudio)
        } else if refusesSignIn {
            client?.urlProtocol(self, didLoad: Self.json(["error": "Unauthorized"]))
        } else if refusesTerminal {
            client?.urlProtocol(self, didLoad: Self.json(["error": "Owner session required"]))
        } else if refusesLogs {
            client?.urlProtocol(self, didLoad: Self.json(["error": "Fixture log access refused"]))
        } else if refusesRemoval {
            client?.urlProtocol(self, didLoad: Self.json(["error": "Synthetic session removal refusal"]))
        } else if refusesReaction {
            client?.urlProtocol(self, didLoad: Self.json(["error": "The owning Agent refused the action"]))
        } else if refusesWorkspace {
            client?.urlProtocol(self, didLoad: Self.json(["error": "Workspace does not exist."]))
        } else {
            client?.urlProtocol(self, didLoad: Self.responseData(for: request))
        }
        client?.urlProtocolDidFinishLoading(self)
    }

    /// `--ui-test-auth-required` is signed in once `/api/auth/login` has received the fixture password (TAL-70).
    /// ponytail: one sign-in for both hosts; keep it per host when a test needs one server signed out beside another.
    private static let isSignedIn = OSAllocatedUnfairLock(initialState: false)

    private static var requiresSignIn: Bool {
        ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.authRequiredArgument)
    }

    /// Under `--ui-test-auth-required`, a login with any other password and every other API path but the auth status
    /// get 401 until a login with the fixture password signs the fixture in.
    private static func refusesSignIn(_ request: URLRequest) -> Bool {
        guard requiresSignIn, let path = request.url?.path, path.hasPrefix("/api/") else { return false }
        if path == "/api/auth/login" {
            let accepted = requestJSON(request)["password"] as? String == UITestFixtureEnvironment.fixturePassword
            if accepted { isSignedIn.withLock { $0 = true } }
            return !accepted
        }
        return path != "/api/auth/status" && !isSignedIn.withLock { $0 }
    }

    override func stopLoading() {
        _ = Self.openLoads.withLockUnchecked { $0.removeValue(forKey: ObjectIdentifier(self)) }
        Self.nativeNoticeStreams.withLockUnchecked { _ = $0.removeValue(forKey: ObjectIdentifier(self)) }
        lifecycleLock.withLock { stopped = true }
        Self.chatState.wakeWaiters()
    }

    private static let sessionCreationFailureLock = NSLock()
    nonisolated(unsafe) private static var didFailSessionCreation = false
    nonisolated(unsafe) private static var initialUploadAttempts = 0
    static var initialUploadAttemptCount: Int { sessionCreationFailureLock.withLock { initialUploadAttempts } }

    private static func failsInitialUpload(_ url: URL) -> Bool {
        guard url.path == "/api/upload", ProcessInfo.processInfo.arguments.contains("--ui-test-fail-first-upload") else { return false }
        return sessionCreationFailureLock.withLock {
            initialUploadAttempts += 1
            return initialUploadAttempts == 1
        }
    }

    /// True once, for the first new-chat request, under `--ui-test-fail-first-session-creation`.
    private static func failsSessionCreation(_ url: URL) -> Bool {
        guard url.path == "/api/session/new",
              (ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.failFirstSessionCreationArgument)
                  || ProcessInfo.processInfo.arguments.contains("--ui-test-refuse-first-session-creation"))
        else { return false }
        return sessionCreationFailureLock.withLock {
            defer { didFailSessionCreation = true }
            return !didFailSessionCreation
        }
    }

    private static let relayKeysRevoked = OSAllocatedUnfairLock(initialState: false)

    private static let compressionStartedAt = Date().timeIntervalSince1970 - 65

    private struct FixtureServerUpdate {
        enum Stage { case installing, waiting, restarting, finished, failed }
        let id = UUID().uuidString.lowercased()
        static let revision = String(repeating: "b", count: 40)
        static let token = String(repeating: "c", count: 32)
        let target: String
        let tabID: String
        var stage = Stage.installing
        var finishAt = ContinuousClock.now.advanced(by: .seconds(5))

        var notification: [String: Any] {
            let active = stage == .installing || stage == .restarting
            let agent = target == "agent"
            let stepID = agent ? "agent_ready" : "ready"
            let name = agent ? "Hermes Agent" : "Talaria Web"
            func step(_ id: String, _ label: String, _ state: String) -> [String: String] {
                ["id": id, "label": label, "state": state]
            }
            let installed = step("install", "Installing", "done")
            let ready = step(stepID, agent ? "Agent responding" : "Ready", "pending")
            let phase: String
            let close: String
            let steps: [[String: String]]
            let actions: [[String: Any]]
            switch stage {
            case .installing:
                (phase, close, actions) = ("applying", "none", [])
                steps = [step("install", "Installing", "active"), step("web_restart", "Restarting Talaria Web", "pending"), ready]
            case .waiting:
                (phase, close) = ("waiting_for_idle", "restart_later")
                actions = [["id": "restart_gateway_now-fixture", "label": "Restart now", "style": "destructive", "acknowledges": false]]
                steps = [installed, step("gateway_wait", "Waiting for 2 gateway tasks", "active"),
                         step("gateway_restart", "Restarting gateway", "pending"), ready]
            case .restarting:
                (phase, close, actions) = ("restarting", "none", [])
                steps = [installed, step("gateway_restart", "Restarting gateway", "active"), ready]
            case .finished:
                (phase, close, actions) = ("succeeded", "auto", [])
                steps = [installed, step(agent ? "gateway_restart" : "web_restart", agent ? "Restarting gateway" : "Restarting Talaria Web", "done"),
                         step(stepID, "\(name) 0.0.2-fixture is running", "done")]
            case .failed:
                (phase, close, actions) = ("failed", "close", [])
                steps = [step("install", "Installing", "failed"), ready]
            }
            return [
                "id": id, "target": target, "kind": "update", "phase": phase, "severity": "info", "persistent": false,
                "requires_acknowledgement": false, "actions": actions, "title": "\(name) update",
                "message": stage == .failed ? "The synthetic update could not be installed." : "\(name) update",
                "created_at": "2026-10-18T12:00:00Z", "updated_at": "2026-10-18T12:00:00Z", "unread": false, "active": active,
                "requires_interaction": false, "can_dismiss": false, "steps": steps, "presents_dialog": active, "dialog_close": close
            ]
        }
    }

    private static var showsServerUpdates: Bool {
        ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.serverUpdatesArgument)
    }

    private static let fixtureUpdateInbox: Data = {
        var failed = FixtureServerUpdate(target: "agent", tabID: "update-inbox", stage: .failed).notification
        failed["detail"] = "The build could not resolve a required package.\nCheck the build log before retrying the update."
        var finished = FixtureServerUpdate(target: "webui", tabID: "update-inbox", stage: .finished).notification
        finished["detail"] = NSNull()
        return json([
            "scope_id": "ui-fixture-scope", "notifications": [failed, finished], "unread_count": 0,
            "clearable_count": 0, "can_clear": false, "tab_update": NSNull()
        ])
    }()

    private static func fixtureApplyUpdate(_ request: URLRequest) -> Data {
        let body = requestJSON(request)
        guard let target = body["target"] as? String, let tabID = body["tab_id"] as? String else {
            return json(["ok": false, "message": "Missing update target or tab"])
        }
        if target == "agent" {
            let confirmed = body["confirmed_agent_revision"] as? String == FixtureServerUpdate.revision
            let refreshed = body["agent_refresh_token"] as? String == FixtureServerUpdate.token
            if !confirmed || !refreshed {
                var response: [String: Any] = [
                    "ok": false, "confirmation_required": true, "candidate_revision": FixtureServerUpdate.revision,
                    "message": confirmed ? "Active dashboard work may be interrupted by a graceful refresh." : "This revision is outside the checked support window."
                ]
                if confirmed { response["refresh_confirmation"] = ["token": FixtureServerUpdate.token, "services": ["synthetic.dashboard"]] }
                return json(response)
            }
        }
        let update = FixtureServerUpdate(target: target, tabID: tabID)
        serverUpdate.withLock { $0 = update }
        return json(["ok": true, "notification_id": update.id])
    }

    private static func fixtureUpdateNotifications(tabID: String?) -> Data {
        serverUpdate.withLock { update in
            if let current = update, current.finishAt <= .now {
                switch current.stage {
                case .installing where ProcessInfo.processInfo.arguments.contains("--ui-test-server-update-failure"): update?.stage = .failed
                case .installing: update?.stage = current.target == "agent" ? .waiting : .finished
                case .waiting where tabID == nil && ProcessInfo.processInfo.arguments.contains("--ui-test-server-update-deferred"):
                    update?.stage = .restarting
                    update?.finishAt = .now.advanced(by: .seconds(5))
                case .restarting: update?.stage = .finished
                case .waiting, .finished, .failed: break
                }
            }
            let record = update?.notification
            return json([
                "scope_id": "ui-fixture-scope", "notifications": record.map { [$0] } ?? [], "unread_count": 0,
                "clearable_count": 0, "can_clear": false, "tab_update": (tabID == update?.tabID ? record : nil) as Any? ?? NSNull()
            ])
        }
    }

    private static func responseData(for request: URLRequest) -> Data {
        guard let url = request.url else { return json([:]) }
        if ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.cronCompletionNotificationsArgument),
           let completionResponse = cronCompletionResponse(for: request) {
            return completionResponse
        }
        switch url.path {
        case "/v1/devices/fixture-device" where request.httpMethod == "PUT":
            return json(["ok": true])
        case "/v1/activity-snapshot" where ProcessInfo.processInfo.arguments.contains(UITestFixtureLaunch.approvalBadgeArgument):
            let state = chatState.snapshot()
            return json(["aggregate": NSNull(), "waitingCount": state.started && !state.approvalAnswered ? 1 : 0])
        case "/v1/devices/fixture-device/publisher-subscriptions":
            let revoked = relayKeysRevoked.withLock { $0 }
            let publishers: [[String: Any]] = revoked ? [] : [[
                "publisherId": UITestFixtureEnvironment.serverURL.absoluteString,
                "label": "Fixture Server", "subscribed": true, "canRevokeKeys": true,
            ]]
            return json(["publishers": publishers])
        case "/v1/publisher-keys" where request.httpMethod == "DELETE":
            relayKeysRevoked.withLock { $0 = true }
            return json(["ok": true])
        case "/health" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.sessionFindArgument):
            return json(["status": "ok", "session_find": true])
        case "/health":
            return json(["status": "ok"])
        case "/api/auth/status" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.personIsolationArgument):
            return json([
                "auth_enabled": true, "logged_in": true,
                "person_isolation": ["version": 1, "enabled": true],
                "person": ["id": "oidc:fixture-person", "display_name": "alex@example.invalid"],
            ])
        case "/api/auth/status" where requiresSignIn:
            return json(["auth_enabled": true, "logged_in": isSignedIn.withLock { $0 }, "password_auth_enabled": true])
        case "/api/auth/status" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.terminalMemberArgument):
            return json(["auth_enabled": true, "logged_in": true, "bound_profile": "fixture-profile", "can_manage_server": false])
        case "/api/auth/status" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.terminalOwnerArgument):
            return json(["auth_enabled": true, "logged_in": true, "can_manage_server": true])
        case "/api/auth/status":
            return json(["auth_enabled": false, "logged_in": true])
        case "/api/terminal/read":
            return json(["terminal_id": "term_fixture", "output": "Checks passed.", "lines": 1, "next_event_id": 1,
                         "truncated": false, "running": false, "exit_code": 0, "replaces_last_line": false])
        case "/api/auth/login":
            return json(["ok": true])
        case "/api/sessions" where URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?
            .contains { $0.name == "include_archived" && $0.value == "1" } == true:
            return archivedSessionsResponse()
        case "/api/sessions" where url.host == UITestFixtureEnvironment.secondServerURL.host:
            return json(["sessions": [session(id: secondServerSessionID, title: secondServerSessionTitle)], "archived_count": 0])
        case "/api/sessions":
            return sessionsResponse()
        case "/api/session/branch" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.forkSessionArgument):
            return json(["session_id": forkSessionID])
        case "/api/session/rename":
            let body = requestJSON(request)
            guard let id = body["session_id"] as? String, let title = body["title"] as? String else {
                return json(["error": "Missing session ID or title"])
            }
            renamedSessions.withLock { $0[id] = title }
            return json(["session": session(id: id, title: title), "search_title": title])
        case "/api/session/delete":
            if let id = requestJSON(request)["session_id"] as? String {
                recoveryState.withLock { _ = deletedSessionIDs.insert(id) }
            }
            return json(["ok": true])
        case "/api/session/archive":
            let body = requestJSON(request)
            if let id = body["session_id"] as? String, let archived = body["archived"] as? Bool {
                recoveryState.withLock {
                    if archived { archivedSessionIDs.insert(id) } else { archivedSessionIDs.remove(id) }
                }
            }
            return json(["ok": true])
        case "/api/sessions/search":
            // TAL-308: the server answers from the `/api/sessions` rows for the sidebar's project and visibility
            // filters, in their order, and the App shows exactly that set; title matches stand in for its title,
            // metadata and content search (`SessionService.sidebarSearch`).
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
            let query = value("q") ?? ""
            let projectID = value("project_id")
            let hiddenKinds = [
                ("cli", "show_cli_sessions"), ("claude_code", "show_claude_code_sessions"),
                ("cron", "show_cron_sessions"), ("webhook", "show_webhook_sessions")
            ].filter { value($0.1) == "0" }.map(\.0)
            let list = (try? JSONSerialization.jsonObject(with: sessionsResponse())) as? [String: Any]
            let matches = (list?["sessions"] as? [[String: Any]] ?? []).compactMap { row -> [String: Any]? in
                let rowProject = row["project_id"] as? String
                if let projectID, projectID == "none" ? rowProject != nil : rowProject != projectID { return nil }
                if let kind = row["source_kind"] as? String, hiddenKinds.contains(kind) { return nil }
                if ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.historyPagingArgument),
                   row["session_id"] as? String == sessionID,
                   ["history prompt 1874", "old server hit", "stale hit", "metadata hit"].contains(query) {
                    var hit = row
                    hit["match_type"] = query == "metadata hit" ? "metadata" : "content"
                    if query == "history prompt 1874" { hit["match_message_idx"] = 1_874 }
                    if query == "stale hit" { hit["match_message_idx"] = 2_050 }
                    hit["match_preview"] = query == "history prompt 1874" ? "History prompt 1874." : query
                    return hit
                }
                return query.isEmpty || (row["title"] as? String)?.localizedCaseInsensitiveContains(query) == true ? row : nil
            }
            return json(["sessions": matches, "query": query, "count": matches.count, "sidebar_filtered": true])
        case "/api/sessions/bulk":
            let ids = requestJSON(request)["session_ids"] as? [String] ?? []
            return json(["results": ids.map { ["session_id": $0, "ok": true] }])
        case "/api/session/execution-modes" where servesExecutionModes:
            return executionModesResponse()
        case "/api/session/find" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.sessionFindArgument):
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            guard items.first(where: { $0.name == "session_id" })?.value == sessionID,
                  let fixture = sessionFindFixture, var response = fixture["response"] as? [String: Any] else {
                return json(["error": "Unknown fixture session"])
            }
            response["session_id"] = sessionID
            if items.first(where: { $0.name == "q" })?.value != fixture["query"] as? String {
                response["matches"] = []
                response["count"] = 0
            }
            return json(response)
        case "/api/session" where sessionDetail.withLock({ $0 }) != nil:
            return sessionDetail.withLock { $0 } ?? Data()
        case "/api/session/anchor-scene" where anchorScenePage.withLock({ $0 }) != nil:
            return anchorScenePage.withLock { $0 } ?? Data()
        case "/api/session" where servesOwnerChat:
            return ownerSessionResponse()
        case "/api/chat/owner-action":
            return ownerActionResponse(request)
        case "/api/session" where UITestFixtureEnvironment.hasBranchedFrom:
            return branchedSessionResponse(url)
        case "/api/session":
            return sessionResponse(url)
        case "/api/render/diagram" where request.httpMethod == "POST"
            && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.diagramPreviewsArgument):
            let body = requestJSON(request)
            switch (body["kind"] as? String, body["source"] as? String) {
            case ("svg", previewSVGSource): return json(["svg": previewSVGSource])
            case ("svg", invalidSVGSource): return json(["error": "Could not preview this image."])
            case ("mermaid", previewDiagramSource): return json(["svg": previewDiagramImage])
            case ("mermaid", invalidMermaidSource): return json(["error": "Expected a Mermaid diagram."])
            default: return json(["error": "Unexpected fixture diagram request."])
            }
        case "/api/media" where UITestFixtureEnvironment.hasTranscriptMedia:
            return url.query?.contains(".mp3") == true ? transcriptMediaAudio : transcriptMediaImage
        case "/api/background/tasks" where servesOwnerWork:
            return ownerWorkTasksResponse()
        case "/api/background/stop" where servesOwnerWork, "/api/background/steer" where servesOwnerWork:
            return ownerWorkControlResponse(request, path: url.path)
        case "/api/background/result" where servesOwnerWork:
            return json(["task_id": "owner-work-resident", "text": "read_file logs/app.log"])
        case "/api/background/tasks" where UITestFixtureEnvironment.hasBackgroundUpdates:
            let tasks = Self.backgroundTasks()
            var answer: [String: Any] = ["session_id": sessionID, "agent_available": true, "tasks": tasks, "pinned_count": tasks.filter { $0["pinned"] as? Bool == true }.count]
            answer["delegation_status"] = Self.backgroundDelegationStatus.withLock { $0 }.flatMap { try? JSONSerialization.jsonObject(with: $0) }
            return json(answer)
        case "/api/background/result" where UITestFixtureEnvironment.hasBackgroundUpdates:
            return json(["task_id": "bg-ui", "text": Self.backgroundResultText])
        case "/api/background/dismiss" where UITestFixtureEnvironment.hasBackgroundUpdates:
            Self.backgroundDismissed.withLock { $0 = true }
            return json(["ok": true, "task": Self.backgroundTasks()[1]])
        case "/api/session/tool-result" where UITestFixtureEnvironment.hasCompanionTurn:
            // TAL-1478: a read's whole result, whose file the companion page opens.
            return json([
                "tool_call_id": "ui-fixture-tool",
                "result": "fixture result, in full",
                "result_view": ["text": "fixture result, in full", "file_excerpt": [
                    "path": Self.companionFiles[1], "focus_path": Self.companionFiles[1], "language": "swift", "start_line": 1,
                    "lines": [["n": 1, "text": "fixture result, in full"]], "total_lines": 1, "truncated": false
                ]]
            ])
        case "/api/session/tool-result":
            return json([
                "tool_call_id": "ui-fixture-tool",
                "result": "fixture result, in full",
                "result_view": ["text": "fixture result, in full"]
            ])
        case "/api/session/truncate" where requestJSON(request)["confirm_token"] as? String != "fixture-rows":
            // TAL-929: the server holds a cut of more than one user turn until it is confirmed, with its counts.
            return json([
                "ok": false, "confirm_required": true, "discard_user_turns": 3, "discard_messages": 5,
                "confirm_token": "fixture-rows"
            ])
        case "/api/session/truncate":
            // TAL-2066: the confirmed cut returns the edited message's image and counts one file it could not keep.
            return json([
                "ok": true,
                "last_user_attachments": [["filename": "edit.png", "path": "/fixture/attachments/edit.png", "mime": "image/png", "is_image": true, "size": 273]],
                "dropped_attachment_count": 1
            ])
        case "/api/session/undo":
            // TAL-2071: the undone turns changed files that are still on disk.
            return json([
                "ok": true, "removed_count": 2, "removed_preview": "Edit the notes",
                "changed_files": ["notes.txt", "src/app.ts"]
            ])
        case "/api/file/raw" where url.query?.contains("edit.png") == true:
            return transcriptMediaImage
        case "/api/session/new":
            // The title echoes the requested profile so a UI test can see that a
            // "new chat in <profile>" entry point pinned the session (TAL-77).
            let body = requestJSON(request)
            let requestedProfile = body["profile"] as? String
            let created = session(
                id: newSessionID,
                title: requestedProfile.map { "New Fixture Chat (\($0))" } ?? "New Fixture Chat",
                overrides: body
            )
            if let mode = body["execution_mode"] as? String {
                return json(["session": diagnosticSession(created, mode: mode)])
            }
            return json(["session": created])
        case "/api/session/update":
            let body = requestJSON(request)
            return json(["ok": true, "session": session(id: body["session_id"] as? String ?? sessionID,
                                                        title: "Fixture Session", overrides: body)])
        case "/api/upload":
            if ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.failAttachmentUploadsArgument) {
                return json(["error": "Fixture upload failed."])
            }
            // Shared attachments upload before the composer can show them, so the
            // fixture has to accept one (TAL-81). Only a non-empty path is required;
            // the composer labels the chip with the local filename. An image upload
            // reports itself as one, as the server does, so the composer shows its
            // thumbnail (TAL-634).
            let body = requestBody(request).map { String(decoding: $0, as: UTF8.self) } ?? ""
            let isImage = [".jpg\"", ".jpeg\"", ".png\"", ".heic\""].contains { body.localizedCaseInsensitiveContains($0) }
            return json([
                "path": "/fixture/uploads/shared",
                "mime": isImage ? "image/jpeg" : "application/octet-stream",
                "is_image": isImage
            ])
        case "/api/projects":
            return json(["projects": []])
        case "/api/profile/avatar":
            return transcriptMediaImage
        case "/api/profiles", "/api/profile/update", "/api/profile/delete", "/api/profile/switch":
            return profileState.withLock { state in
                if state.rows.isEmpty {
                    state.rows = [
                        ["name": .string("fixture-profile"), "display_name": .string("Fixture Profile"),
                         "is_default": .bool(true), "description": .string("A fixture assistant for profile management."),
                         "path": .string("/fixture/profiles/default"), "gateway_mode": .string("served"),
                         "enabled_skills": .number(3), "total_skills": .number(7), "has_env": .bool(true),
                         "pending_writes": .number(2), "display_name_overridden": .bool(false),
                         "model": .string("fixture-model"), "provider": .string("fixture-provider")],
                        ["name": .string("fixture-work"), "display_name": .string("Research Bot"),
                         "is_default": .bool(false), "description": .string("Finds primary sources."),
                         "path": .string("/fixture/profiles/work"), "gateway_mode": .string("parked"),
                         "enabled_skills": .number(2), "total_skills": .number(5), "has_env": .bool(false),
                         "display_name_overridden": .bool(true), "model": .string("fixture-model"),
                         "provider": .string("fixture-provider")]
                    ]
                }
                let body = requestJSON(request)
                let name = body["name"] as? String ?? ""
                if ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.botChatArgument) {
                    if !state.rows.contains(where: { $0["name"] == .string("fixture-code") }) {
                        state.rows.append(contentsOf: [
                            ["name": .string("fixture-code"), "display_name": .string("Coding Bot")],
                            ["name": .string("fixture-write"), "display_name": .string("Writing Bot")]
                        ])
                    }
                    for index in state.rows.indices {
                        let work = state.rows[index]["name"] == .string("fixture-work")
                        let tip = work && url.path == "/api/profile/switch" ? forkSessionID : "\(sessionID)-\(index + 2)"
                        state.rows[index]["canonical_session"] = .object(["session_id": .string(sessionID), "tip_session_id": .string(tip)])
                        if work && url.path == "/api/profiles" {
                            state.rows[index]["has_avatar"] = .bool(true)
                            state.rows[index]["avatar_url"] = .string("./api/profile/avatar?name=fixture-work")
                        }
                    }
                }
                if url.path == "/api/profile/update", let index = state.rows.firstIndex(where: { $0["name"] == .string(name) }) {
                    for key in ["display_name", "description"] {
                        if let value = body[key] as? String { state.rows[index][key] = .string(value) }
                    }
                    return try! JSONEncoder().encode(["ok": JSONValue.bool(true), "profile": .object(state.rows[index])])
                }
                if url.path == "/api/profile/delete" {
                    state.rows.removeAll { $0["name"] == .string(name) }
                    return json(["ok": true, "name": name])
                }
                if url.path == "/api/profile/switch" { state.active = name }
                for index in state.rows.indices { state.rows[index]["is_active"] = .bool(state.rows[index]["name"] == .string(state.active)) }
                let rows = state.rows.map { stored in
                    var row = stored
                    if url.path == "/api/profiles", row["model"] == .string("fixture-model") {
                        row["model_label"] = .string("Fixture Model")
                        row["provider_label"] = .string("Fixture Provider")
                    }
                    return JSONValue.object(row)
                }
                return try! JSONEncoder().encode(["profiles": JSONValue.array(rows),
                                                 "active": .string(state.active), "single_profile_mode": .bool(false)])
            }
        case "/api/providers":
            return json([
                "active_provider": "fixture-provider",
                "providers": [[
                    "id": "fixture-provider",
                    "display_name": "Fixture Provider",
                    "has_key": true,
                    "is_active": true,
                    "key_source": "env_file",
                    "key_source_kind": "env",
                    "models": [],
                    "models_total": 0
                ]]
            ])
        case "/api/provider/quotas":
            if panelScenario != nil { return json(["providers": []]) }
            if let sourceID = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "source" })?.value {
                targetedQuotaReads.withLock { $0.append(sourceID) }
            }
            return providerQuotasResponse()
        case "/api/insights":
            return insightsResponse(url)
        case "/api/reasoning":
            if let task = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "auxiliary_task" })?.value,
               let rows = auxiliaryModelsResponse()["tasks"] as? [[String: Any]],
               let reasoning = rows.first(where: { $0["task"] as? String == task })?["reasoning"] {
                return json(["auxiliary_reasoning": reasoning])
            }
            return reasoningDefaults.withLock { state in
                if request.httpMethod == "POST" {
                    let body = requestJSON(request)
                    if let effort = body["effort"] as? String { state.effort = effort }
                    if let display = body["display"] as? String { state.thinking = display == "show" }
                }
                return json([
                    "show_reasoning": state.thinking,
                    "reasoning_effort": state.effort,
                    "supported_efforts": ["low", "medium", "high"],
                    "effort_options": ["low", "medium", "high"],
                    "supports_reasoning_effort": true,
                    "supports_session_scope": true,
                    "supports_thinking_toggle": true
                ])
            }
        case "/api/models/picker":
            return json(settingsModelPickerResponse(url))
        case "/api/models/favorite", "/api/models/hidden":
            let body = requestJSON(request)
            let provider = body["provider_id"] as? String ?? ""
            let model = body["model"] as? String ?? ""
            let favorite = body["favorite"] as? Bool
            let hidden = body["hidden"] as? Bool
            modelPreferences.withLock { state in
                if let favorite {
                    if favorite { state.favorites[provider, default: []].insert(model) }
                    else { state.favorites[provider]?.remove(model) }
                }
                if let hidden {
                    if hidden { state.hidden[provider, default: []].insert(model) }
                    else { state.hidden[provider]?.remove(model) }
                }
            }
            let picker = settingsModelPickerResponse(url)
            return json(["ok": true, "favorites": picker["favorites"] ?? [], "hidden_models": picker["hidden_models"] ?? []])
        case "/api/models":
            return json([
                "groups": settingsModelPickerResponse(url)["groups"] ?? [],
                "models": [["id": "fixture-model", "label": "Fixture Model"]],
                "default_model": "fixture-model",
                "default_option_id": "fixture-model",
                "default_provider_id": "fixture-provider",
                "default_bare_id": "fixture-model",
                "active_provider": "fixture-provider"
            ])
        case "/api/model/auxiliary":
            return json(auxiliaryModelsResponse())
        case "/api/model/fallback":
            return fallbackCheck.withLock { $0 } ?? json(["available": true, "entries": []])
        case "/api/model/set":
            let body = requestJSON(request)
            if body["scope"] as? String == "auxiliary", let task = body["task"] as? String {
                let model = body["model"] as? String
                let provider = body["provider"] as? String
                let writesReasoning = body.keys.contains("reasoning_effort")
                let effort = body["reasoning_effort"] as? String
                auxiliarySelections.withLock { values in
                    if task == "__reset__" { values = ["__reset__": ("", "auto", nil, true)] }
                    else {
                        var saved = values[task] ?? values["__reset__"] ?? (nil, nil, nil, false)
                        if let model { saved.model = model; saved.provider = provider }
                        if writesReasoning { saved.effort = effort; saved.writesReasoning = true }
                        values[task] = saved
                    }
                }
            }
            return json(["ok": true, "auxiliary": auxiliaryModelsResponse()])
        case "/api/file" where servesCompanionFiles:
            return companionFileResponse(url)
        case "/api/list" where servesCompanionFiles:
            return companionListResponse()
        case "/api/workspaces":
            return json(["workspaces": [["path": "/fixture", "name": "Fixture Workspace"]]])
        case "/api/workspaces/suggest":
            return json(["suggestions": ["/fixture"], "prefix": "/fixture"])
        case "/api/commands":
            return json(["commands": []])
        case "/api/goal" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.goalArgument):
            return json(["ok": true, "action": "status", "goal": ["goal": "Ship the release notes", "status": "active"]])
        case "/api/git-info" where UITestFixtureEnvironment.hasCompanionTurn:
            return json(["git": ["is_git": true, "branch": "main", "dirty": Self.companionTurnFiles.count, "ahead": 0, "behind": 0]])
        case "/api/git/status" where UITestFixtureEnvironment.hasCompanionTurn:
            return json(["git": ["is_git": true, "branch": "main", "ahead": 0, "behind": 0, "truncated": false,
                                 "files": Self.companionTurnFiles.map {
                                     ["path": $0, "status": "M", "change_kind": "modified", "diff_kind": "unstaged", "unstaged": true,
                                      "additions": 1, "deletions": 0]
                                 }]])
        case "/api/git/diff" where UITestFixtureEnvironment.hasCompanionTurn:
            return companionDiffResponse(url)
        case "/api/git-info" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.gitRepositoryArgument):
            return json(["git": ["is_git": true, "branch": "main", "dirty": 0, "ahead": 0, "behind": 0]])
        case "/api/git/status" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.gitRepositoryArgument):
            return json(["git": ["is_git": true, "branch": "main", "ahead": 0, "behind": 0, "files": [], "truncated": false]])
        case "/api/git/branches" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.gitRepositoryArgument):
            return json(["branches": ["is_git": true, "current": "main", "detached": false, "local": [["name": "main"]], "remote": []]])
        case "/api/personalities":
            return json(["personalities": [], "autocomplete_names": ["none"]])
        case "/api/skills":
            return json(["skills": []])
        case "/api/session/compress/start", "/api/session/compress/status":
            // TAL-1006: a manual compression job that keeps running, started 65 s before the first request.
            return json(["ok": true, "status": "running", "session_id": sessionID, "started_at": compressionStartedAt])
        case "/api/chat/start" where UITestTalkFixture.isActive:
            let body = requestJSON(request)
            let id = body["session_id"] as? String ?? sessionID
            let turnID = UITestTalkFixture.recordTurn(body["message"] as? String ?? "", in: id)
            return json(["stream_id": turnID, "turn_id": turnID, "session_id": id])
        case "/api/chat/stream/status" where UITestTalkFixture.isActive:
            return json(["active": UITestTalkFixture.isRunning, "stream_id": UITestTalkFixture.currentTurnID, "replay_available": false])
        case "/api/tts" where UITestTalkFixture.isActive:
            return talkReplyAudio
        case "/api/chat/start":
            chatState.startChat()
            return json(["stream_id": chatStreamID, "session_id": sessionID])
        case "/api/chat/cancel":
            let streamID = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "stream_id" }?.value
            if let streamID, streamID.hasPrefix(monitorStreamPrefix) {
                recoveryState.withLock { _ = cancelledMonitorStreamIDs.insert(streamID) }
                return json(["ok": true, "cancelled": true, "stream_id": streamID])
            }
            chatState.cancel()
            return json(["ok": true, "cancelled": true, "stream_id": chatStreamID])
        case "/api/chat/stream/status":
            return json([
                "active": !chatState.snapshot().settled,
                "stream_id": chatStreamID,
                "replay_available": false
            ])
        case "/api/chat/steer/withdraw":
            let steerID = requestJSON(request)["steer_id"] as? String
            chatState.withdrawSteer(id: steerID)
            return json(["withdrawn": true, "text": Self.pendingSteerText])
        case "/api/chat/steer/send-now":
            return json(["redirected": false, "outcome": "next_step"])
        case "/api/chat/steer":
            let steerID = requestJSON(request)["steer_id"] as? String
            chatState.acceptSteer(id: steerID)
            return json([
                "accepted": true,
                "stream_id": chatStreamID,
                "steer_id": steerID ?? "ui-fixture-steer"
            ])
        case "/api/approval/respond":
            chatState.answerApproval()
            return json(["ok": true, "choice": "once"])
        case "/api/approval/pending":
            if ProcessInfo.processInfo.arguments.contains("--ui-test-prompt-withdrawn"), !chatState.snapshot().started {
                return json(["pending_count": 0, "withdrawn": ["kind": "approval", "reason": "timeout"]])
            }
            // The full chat's approval stays pending until answered, as a Live Activity's Allow reads it (TAL-1463).
            let state = chatState.snapshot()
            guard UITestChatScenario.current == .full, state.started, !state.approvalAnswered else {
                return json(["pending_count": 0])
            }
            return json([
                "pending": ["approval_id": "ui-fixture-approval", "head_id": UITestFixtureURLProtocol.approvalHeadID], "pending_count": 1
            ])
        case "/api/clarify/respond":
            let answers = requestJSON(request)["answers"] as? [String: Any] ?? [:]
            chatState.answerClarification(answers)
            return json(["ok": !answers.isEmpty])
        case "/api/clarify/pending":
            return json(["pending_count": 0])
        case _ where url.path.hasPrefix(connectionOperationPathPrefix):
            return connectionOperationResponse(request)
        case "/api/updates/apply" where showsServerUpdates:
            return fixtureApplyUpdate(request)
        case "/api/update-notifications" where showsServerUpdates:
            let tabID = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "tab_id" }?.value
            return fixtureUpdateNotifications(tabID: tabID)
        case _ where showsServerUpdates && url.path.hasSuffix("/actions/restart_gateway_now-fixture"):
            return serverUpdate.withLock { update in
                guard let current = update, current.stage == .waiting,
                      url.path == "/api/update-notifications/\(current.id)/actions/restart_gateway_now-fixture" else {
                    return json(["error": "No gateway restart is waiting"])
                }
                update?.stage = .restarting
                update?.finishAt = .now.advanced(by: .seconds(3))
                return json(update?.notification ?? [:])
            }
        case "/api/update-notifications" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.updateNotificationsArgument):
            return fixtureUpdateInbox
        case "/api/update-notifications":
            return json(["scope_id": "ui-fixture-scope", "notifications": [], "unread_count": 0, "clearable_count": 0, "can_clear": false])
        case "/api/toolsets":
            let override = requestJSON(request)["toolsets"] as? [String]
            let selected = override ?? ["file"]
            let rows: [[String: Any]] = [
                ["name": "file", "description": "Read and write files", "available": true, "selected": selected.contains("file"), "unavailable_reason": NSNull(), "group": "available"],
                ["name": "web", "description": "Search and read the web", "available": true, "selected": selected.contains("web"), "unavailable_reason": NSNull(), "group": "available", "stripped_tools": ["web_search"], "stripped_by": ["search"]],
                ["name": "todo", "description": "Task lists", "available": false, "selected": selected.contains("todo"), "unavailable_reason": "disabled", "group": "not_available"]
            ]
            return json([
                "toolsets": rows.map { row in
                    var projected = row
                    projected["can_deselect"] = (row["available"] as? Bool == true)
                        && (!selected.contains(row["name"] as? String ?? "") || selected.count > 1)
                    return projected
                },
                "selected_toolsets": selected, "using_defaults": override == nil, "default_toolsets": ["file"]
            ])
        case "/api/session/toolsets":
            // Like the server: trimmed, blanks dropped, nothing left is the profile's defaults.
            let names = (requestJSON(request)["toolsets"] as? [String] ?? [])
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .filter { !$0.isEmpty }
            let saved = names.isEmpty ? nil : names
            sessionToolsets.withLock { $0 = saved }
            return json(["ok": true, "enabled_toolsets": saved.map { $0 as Any } ?? NSNull()])
        case "/api/logs":
            let query = Dictionary(uniqueKeysWithValues: (URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            let file = query["file"] ?? "agent"
            let tail = Int(query["tail"] ?? "500") ?? 500
            let lines = file == "bootstrap" || ProcessInfo.processInfo.arguments.contains("--ui-test-empty-logs") ? [] : (1...tail).map { "2026-11-12 10:00:00 INFO Fixture log line \($0)" }
            return json([
                "file": file, "tail": tail, "lines": lines, "total_bytes": 65536, "mtime": 1794477600,
                "truncated": !lines.isEmpty, "hint": "Bootstrap has not written a log yet.",
                "files": ["agent", "webui", "gateway", "bootstrap"].map { ["id": $0, "exists": $0 != "bootstrap"] as [String: Any] }
            ])
        case "/api/updates/check":
            let installed = installedServerUpdate
            return json([
                "webui": ["state": installed == "webui" ? "up_to_date" : "release_ready", "can_apply": installed != "webui", "behind": 1,
                          "current_version": "0.0.1-fixture", "target_version": "0.0.2-fixture", "summary_available": true,
                          "latest_release_tag": "web-v0.0.3-preview.4-settings-release-layout-fixture", "latest_release_tag_distinct": true],
                "agent": showsServerUpdates && installed != "agent"
                    ? ["state": "release_ready", "can_apply": true, "current_version": "0.0.1-fixture", "target_version": "0.0.2-fixture",
                       "latest_release_tag": "v0.0.3-fixture", "latest_release_tag_distinct": true]
                    : ["state": "up_to_date", "current_version": "0.0.1-fixture", "summary_available": false,
                       "latest_release_tag": "v0.0.3-fixture", "latest_release_tag_distinct": true]
            ])
        case "/api/speech/voice", "/api/speech/voice/key":
            // TAL-2859: ElevenLabs with a key and voice search, so every Assistant voice row shows.
            let body = request.httpMethod == "POST" ? requestJSON(request) : [:]
            let keySet = url.path.hasSuffix("/key") ? body["api_key"] is String : nil
            let (provider, voiceID, voiceName, modelID) = (body["provider"] as? String, body["voice_id"] as? String,
                                                           body["voice_name"] as? String, body["model_id"] as? String)
            let voice = speechVoice.withLock { voice in
                if let keySet { voice.keySet = keySet }
                if let provider { voice.provider = provider }
                if let voiceID { voice.voiceID = voiceID; voice.voiceName = voiceName }
                if let modelID { voice.modelID = modelID }
                return voice
            }
            let eleven = voice.provider == "elevenlabs"
            return json([
                "provider": voice.provider, "providers": [["id": "edge", "label": "Edge TTS"], ["id": "elevenlabs", "label": "ElevenLabs"]],
                "key_supported": eleven, "key_set": eleven && voice.keySet, "voice_supported": eleven,
                "voice_id": eleven ? voice.voiceID : NSNull(), "voice_name": (eleven ? voice.voiceName : nil) ?? NSNull(),
                "model_id": eleven ? voice.modelID : NSNull(),
                "model_options": eleven ? [["id": "eleven_flash_v2_5", "label": "Flash v2.5", "fastest": true],
                                           ["id": "eleven_multilingual_v2", "label": "Multilingual v2", "fastest": false]] : [],
                "voice_search_available": eleven && voice.keySet,
                "voice_filters": eleven && voice.keySet
                    ? ["gender": ["female"], "age": ["young"], "language": ["en", "xx"]]
                    : ["gender": [], "age": [], "language": []]
            ] as [String: Any])
        case "/api/speech/voices":
            return json(["voices": [
                ["voice_id": "fixture-voice-1", "name": "Fixture Narrator", "detail": "Calm narrator", "preview_url": "https://fixture.invalid/narrator.mp3"],
                ["voice_id": "fixture-voice-2", "name": "Fixture Host", "detail": "Upbeat host", "preview_url": NSNull()],
            ], "next_page": NSNull()] as [String: Any])
        case "/api/settings/overview":
            // TAL-2845: the Settings root rows' state, agreeing with the fixture's update check and provider list.
            return json(["default_model_label": "Fixture Model", "providers_configured": 1, "tools_enabled": 3,
                         "update_pending": installedServerUpdate != "webui"])
        case "/api/settings":
            let installed = installedServerUpdate
            return serverSettings.withLock { settings in
                if settings.isEmpty {
                    settings = [
                        "bot_name": .string("Fixture Assistant"), "webui_version": .string("0.0.1-fixture"),
                        "provider_quota_thresholds": .object([
                            "warning_remaining_percent": .number(20), "critical_remaining_percent": .number(5),
                            "pace_tolerance_percent": .number(5), "pace_warning_burn_rate_percent": .number(120),
                            "pace_critical_burn_rate_percent": .number(150), "pace_minimum_elapsed_hours": .number(4)
                        ]),
                        "agent_approvals": .bool(true), "max_tokens": .number(8192), "compression_prepare_ahead": .bool(true),
                        "auto_title_refresh_every": .string("10"), "check_for_updates": .bool(true), "auto_apply_updates": .bool(false), "continue_interrupted_chats": .bool(false),
                        "show_tool_lookups": .bool(false), "formatted_tool_results": .bool(true), "inline_tool_media": .bool(true),
                        "tool_row_outcomes": .bool(true), "merge_repeated_tool_calls": .bool(true), "live_tool_progress": .bool(true),
                        "status_chip_current_action": .bool(true), "turn_summary": .bool(true), "explain_approvals": .bool(false), "live_activity_current_tool": .bool(true),
                        "activity_call_details": .bool(true), "talk_thinking_sound": .bool(true),
                        "summarize_updates_automatically": .bool(true), "update_channel": .string("stable"),
                        "update_channels": .array([.string("stable"), .string("nightly"), .string("experimental")]),
                        "agent_update_channel": .string("stable"), "ignore_agent_updates": .bool(false)
                    ]
                }
                if showsServerUpdates {
                    settings["agent_version"] = .string(installed == "agent" ? "0.0.2-fixture" : "0.0.1-fixture")
                    if installed == "webui" { settings["webui_version"] = .string("0.0.2-fixture") }
                }
                if request.httpMethod == "POST",
                   let patch = try? JSONDecoder().decode([String: JSONValue].self, from: json(requestJSON(request))) {
                    settings.merge(patch) { _, saved in saved }
                }
                return try! JSONEncoder().encode(settings)
            }
        case "/api/session/yolo":
            let requested = request.httpMethod == "POST" ? requestJSON(request)["enabled"] as? Bool : nil
            let enabled = recoveryState.withLock {
                if let requested { approvalBypassOverride = requested }
                return approvalBypassOverride
                    ?? ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.approvalBypassArgument)
            }
            return json(["ok": true, "yolo_enabled": enabled])
        case "/api/chat/stream" where ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.askReplyArgument):
            let answer = "The fixture deploy finished at 10:42 with all checks green."
            let done = json([
                "terminal_state": "completed",
                "session": ["session_id": newSessionID, "messages": [
                    ["role": "assistant", "content": answer, "_anchor_activity_scene": [
                        "version": "activity_scene_v1", "activity_rows": [], "final_answer": answer
                    ]]
                ]]
            ])
            return Data("event: token\ndata: {\"text\":\"The fixture deploy\"}\n\nevent: done\ndata: \(String(decoding: done, as: UTF8.self))\n\nevent: stream_end\ndata: {}\n\n".utf8)
        case "/api/chat/stream", "/api/approval/stream", "/api/clarify/stream", "/api/kanban/events/stream":
            return Data("event: stream_end\ndata: {}\n\n".utf8)
        default:
            if url.path.hasPrefix("/api/kanban/") { return kanbanResponseData(for: url) }
            if url.path.hasPrefix("/api/cron"), UITestFixtureEnvironment.hasUnwritableCronStore
                || ProcessInfo.processInfo.arguments.contains("--ui-test-cron-blueprints")
                || ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.cronResponseWrappingArgument) {
                return cronResponseData(for: request)
            }
            return json([:])
        }
    }

    private static func sessionsResponse() -> Data {
        let (removedIDs, cancelledStreams) = recoveryState.withLock { (archivedSessionIDs.union(deletedSessionIDs), cancelledMonitorStreamIDs) }
        var sessions: [[String: Any]] = (0..<18).map { index in
            session(
                id: index == 0 ? sessionID : "ui-fixture-session-\(index)",
                title: index == 0 ? sessionTitle : String(format: "Fixture Session %02d", index)
            )
        }.filter { !removedIDs.contains($0["session_id"] as? String ?? "") }
        if ProcessInfo.processInfo.arguments.contains("--ui-test-scheduled-sessions") {
            for index in sessions.indices {
                sessions[index]["source_kind"] = "cron"
                sessions[index]["sidebar_group"] = "scheduled"
            }
        }
        if ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.runMonitorArgument) {
            // The server lists active sessions first (TAL-306).
            var active: [[String: Any]] = []
            for index in (1...monitorSessionTitles.count).reversed() {
                guard let position = sessions.firstIndex(where: { $0["session_id"] as? String == "ui-fixture-session-\(index)" }),
                      !cancelledStreams.contains(monitorStreamID(index)) else { continue }
                var row = sessions.remove(at: position)
                row["is_streaming"] = true
                row["active_stream_id"] = monitorStreamID(index)
                row["pending_started_at"] = Date().timeIntervalSince1970 - Double(60 * index + 12)
                if index == 3 { row["attention"] = ["kind": "approval", "count": 1, "severity": "critical"] }
                active.insert(row, at: 0)
            }
            sessions.insert(contentsOf: active, at: 0)
        }
        let storage: [String: Any] = ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.corruptAgentStorageArgument)
            ? ["state": "corrupt", "reason": UITestFixtureEnvironment.corruptAgentStorageReason]
            : ["state": "ok", "reason": NSNull()]
        let scheduledCount = sessions.filter { $0["sidebar_group"] as? String == "scheduled" }.count
        return json([
            "sessions": sessions, "archived_count": 0, "agent_storage": storage,
            "scheduled_session_count": scheduledCount, "scheduled_sessions_truncated": false,
            "webhook_session_count": 0, "webhook_sessions_truncated": false,
        ])
    }

    /// The one archived row, which only the archived-sessions screen requests.
    private static func archivedSessionsResponse() -> Data {
        var archived = session(id: "ui-fixture-archived-session", title: "Fixture Archived Session")
        archived["archived"] = true
        archived["message_count"] = 3
        return json(["sessions": [archived], "archived_count": 1])
    }

    static func historyMessages(from start: Int, to end: Int) -> [[String: Any]] {
        (start..<end).map { index -> [String: Any] in
            if UITestFixtureEnvironment.hasLongPrompt, index == 1_954 {
                var prompt = longPromptMessages[2]
                prompt["message_id"] = "history-\(index)"
                prompt["_ts"] = 2_000_000_000 + index
                return prompt
            }
            let initialStart = ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.largeHistoryWindowArgument) ? 1_000 : 1_950
            let boundaryTurn = ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.historyTurnBoundaryArgument)
                && ((initialStart - 10)..<(initialStart + 10)).contains(index)
            let isUser = index.isMultiple(of: 2) && !boundaryTurn
            let content = isUser ? "History prompt \(index)."
                : "History answer \(index).\n\n## Details\n\n" + String(repeating: "A paragraph with **emphasis** and `code`.\n\n", count: 1 + index % 5)
                + "```swift\nlet value = \(index)\nprint(value)\n```\n\n- First item\n- Second item"
            var message: [String: Any] = ["role": isUser ? "user" : "assistant", "content": content,
                    "message_id": "history-\(index)", "_ts": 2_000_000_000 + index]
            if boundaryTurn { message["_turn_id"] = "history-boundary-turn" }
            if boundaryTurn, index == initialStart + 9 {
                let table = "| Channel | Count |\n| --- | ---: |\n" + (0..<24).map { "| Fixture \($0) | \($0 + 20) |" }.joined(separator: "\n")
                var rows: [[String: Any]] = []
                for phase in 0..<4 {
                    rows += [
                        ["row_id": "boundary-reasoning-\(phase)", "order_index": phase * 3, "role": "reasoning", "text": "Inspect phase \(phase)."],
                        ["row_id": "boundary-prose-\(phase)", "order_index": phase * 3 + 1, "role": "prose", "text": "Boundary work \(phase).\n\n" + table],
                        ["row_id": "boundary-steer-\(phase)", "order_index": phase * 3 + 2, "role": "steering", "text": "Continue fixture phase \(phase).", "steering": ["steer_id": "boundary-steer-\(phase)", "consumed": true]]
                    ]
                }
                message["_anchor_activity_scene"] = ["version": "activity_scene_v1", "final_answer": content,
                    "terminal_state": "completed", "has_consumed_steering": true,
                    "expanded_by_default": false, "activity_rows": rows]
            }
            return message
        }
    }

    private static func sessionResponse(_ url: URL) -> Data {
        let requestedID = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?
            .first { $0.name == "session_id" }?.value
        let isFork = ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.forkSessionArgument)
            && requestedID == forkSessionID
        let listedIndex = requestedID.flatMap { id -> Int? in
            guard id.hasPrefix("ui-fixture-session-"),
                  let index = Int(id.dropFirst("ui-fixture-session-".count)), (1..<18).contains(index) else { return nil }
            return index
        }
        if let requestedID, isFork || listedIndex != nil {
            let title = String(format: "Fixture Session %02d", listedIndex ?? 1)
            var detail = session(id: requestedID, title: title)
            detail["messages"] = [["role": "assistant", "content": isFork ? "Fork fixture reply" : "\(title) reply", "_ts": 2_000_000_001]]
            return json(["session": detail])
        }
        if UITestChatScenario.current != nil { return chatSessionResponse(requestedID: requestedID) }
        if [UITestFixtureEnvironment.terminalOwnerArgument, UITestFixtureEnvironment.terminalMemberArgument,
            UITestFixtureEnvironment.terminalLegacyArgument].contains(where: ProcessInfo.processInfo.arguments.contains) {
            var detail = session(id: sessionID, title: sessionTitle)
            detail["messages"] = [[
                "role": "assistant", "content": "", "message_id": "terminal-turn", "_ts": 2_000_000_001,
                "_anchor_activity_scene": [
                    "version": "activity_scene_v1", "expanded_by_default": true,
                    "activity_rows": [[
                        "row_id": "tool:terminal-fixture", "order_index": 0, "role": "tool",
                        "tool": ["id": "terminal-fixture", "name": "terminal_open", "done": true,
                                 "result_view": ["terminal": ["terminal_id": "term_fixture", "title": "Run fixture checks", "command": "npm run check"]]]
                    ]]
                ]
            ]]
            return json(["session": detail])
        }
        if ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.historyPagingArgument) {
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let end = min(2_000, Int(items.first { $0.name == "msg_before" }?.value ?? "") ?? 2_000)
            let isInitial = items.first { $0.name == "msg_before" } == nil
            let pageSize = isInitial && ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.largeHistoryWindowArgument) ? 1_000 : 50
            let start = max(0, end - pageSize)
            var detail = session(id: sessionID, title: sessionTitle)
            detail["messages"] = historyMessages(from: start, to: end)
            detail["_messages_offset"] = start
            detail["_messages_truncated"] = start > 0
            detail["message_count"] = 2_000
            return json(["session": detail])
        }

        if UITestFixtureEnvironment.hasCompactionRow {
            var detail = session(id: sessionID, title: sessionTitle)
            detail["messages"] = [
                ["role": "user", "content": "Plan the migration.", "message_id": "reference-prompt", "_ts": 2_000_000_000, "_turn_id": "plan"],
                ["role": "assistant", "content": "Here is the plan.", "message_id": "reference-plan", "_ts": 2_000_000_001, "_turn_id": "plan"],
                ["role": "marker", "content": "Earlier turns were summarised.", "message_id": "compaction:fixture", "_ts": 2_000_000_001, "_turn_id": "plan",
                 "_marker_kind": "context_compaction", "_display": "row"],
                ["role": "user", "content": "Start step one.", "message_id": "reference-step", "_ts": 2_000_000_002, "_turn_id": "step"],
                ["role": "assistant", "content": "Step one done.", "message_id": "reference-done", "_ts": 2_000_000_003, "_turn_id": "step"]
            ]
            return json(["session": detail])
        }
        if UITestFixtureEnvironment.hasBackgroundUpdates {
            var detail = session(id: sessionID, title: sessionTitle)
            detail["messages"] = backgroundUpdateMessages
            return json(["session": detail])
        }
        if UITestFixtureEnvironment.hasLongBodies {
            var detail = session(id: sessionID, title: sessionTitle)
            detail["messages"] = longBodyMessages
            return json(["session": detail])
        }
        if UITestFixtureEnvironment.hasLongPrompt {
            var detail = session(id: sessionID, title: sessionTitle)
            detail["messages"] = longPromptMessages
            return json(["session": detail])
        }
        if UITestFixtureEnvironment.hasDiffBlocks {
            var detail = session(id: sessionID, title: sessionTitle)
            detail["messages"] = diffBlockMessages
            return json(["session": detail])
        }
        if ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.diagramPreviewsArgument) {
            var detail = session(id: sessionID, title: sessionTitle)
            detail["messages"] = [
                ["role": "user", "content": "Show me the diagrams.", "message_id": "diagram-prompt", "_ts": 2_000_000_300],
                ["role": "assistant", "content": previewFences, "message_id": "diagram-reply", "_ts": 2_000_000_301,
                 "_display_content": previewFences, "_diagram_previews": [
                    ["kind": "svg", "source": previewSVGSource],
                    ["kind": "mermaid", "source": previewDiagramSource],
                    ["kind": "svg", "source": invalidSVGSource],
                    ["kind": "mermaid", "source": invalidMermaidSource]
                 ]]
            ] as [[String: Any]]
            return json(["session": detail])
        }
        if UITestFixtureEnvironment.hasTranscriptMedia {
            var detail = session(id: sessionID, title: sessionTitle)
            detail["messages"] = transcriptMediaMessages
            return json(["session": detail])
        }
        var messages: [[String: Any]] = (0..<48).map { index in
            [
                "role": index.isMultiple(of: 2) ? "user" : "assistant",
                "content": "Fixture message \(index + 1) contains deterministic transcript content for scrolling.",
                "_ts": 2_000_000_000 + index
            ]
        }
        messages.append(contentsOf: linkInteractionMessages)
        if ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.sessionFindArgument),
           let source = sessionFindFixture?["session"] as? [String: Any],
           let sample = source["messages"] as? [[String: Any]] {
            let rendered = sample.map { original -> [String: Any] in
                guard original["message_id"] as? String == "a2", var answer = original["content"] as? String else { return original }
                if ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.sessionFindLongAnswerArgument) {
                    let paragraphs = (1...24).map { "Paragraph \($0) explains how to follow the directions in this reply." }
                    answer = (paragraphs + [answer]).joined(separator: "\n\n")
                }
                var row = original
                row["content"] = answer
                row["_anchor_activity_scene"] = [
                    "version": "activity_scene_v1", "terminal_state": "completed",
                    "final_answer": answer, "expanded_by_default": false,
                    "activity_rows": [["row_id": "fixture:answer", "order_index": 0, "role": "assistant",
                                       "kind": "prose", "text": answer]],
                ]
                return row
            }
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            // A reader starts at the recent window. The match page also needs an answer when Find seeks past it.
            messages.insert(contentsOf: rendered, at: 0)
            let end = min(messages.count, Int(items.first(where: { $0.name == "msg_before" })?.value ?? "") ?? messages.count)
            let start = max(0, end - 50)
            var detail = session(id: sessionID, title: sessionTitle)
            detail["messages"] = Array(messages[start..<end])
            detail["_messages_offset"] = start
            detail["_messages_truncated"] = start > 0
            detail["message_count"] = messages.count
            return json(["session": detail])
        }
        var detail = session(id: sessionID, title: sessionTitle)
        detail["messages"] = messages
        if UITestFixtureEnvironment.hasSessionNotices {
            detail["notices"] = UITestFixtureEnvironment.sessionNotices()
        }
        if ProcessInfo.processInfo.arguments.contains(UITestFixtureEnvironment.goalArgument) {
            detail["goal"] = [
                "text": "Ship the release notes", "status": "parked", "turns_used": 5, "max_turns": 20,
                "reason": "CI running", "parked_until": Date().timeIntervalSince1970 + 600
            ]
        }
        return json(["session": detail])
    }

    private static var sessionFindFixture: [String: Any]? {
        guard let url = Bundle.main.url(forResource: "session-find", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    /// The fixture chat, branched from the list's "Fixture Session 01", or that parent, which links nowhere (TAL-454).
    private static func branchedSessionResponse(_ url: URL) -> Data {
        let parentID = "ui-fixture-session-1"
        let requested = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "session_id" }?.value
        let isParent = requested == parentID
        var detail = session(id: isParent ? parentID : sessionID, title: isParent ? "Fixture Session 01" : sessionTitle)
        let text = isParent ? "Parent fixture" : "Branched fixture"
        detail["messages"] = [
            ["role": "user", "content": "\(text) prompt", "message_id": "\(text) prompt", "_ts": 2_000_000_000],
            ["role": "assistant", "content": "\(text) reply", "message_id": "\(text) reply", "_ts": 2_000_000_001]
        ]
        detail["branched_from"] = isParent ? NSNull() : ["session_id": parentID, "title": "Fixture Session 01"]
        return json(["session": detail])
    }

    static let backgroundResultText = "The repo has three packages."
    private static let backgroundDismissed = OSAllocatedUnfairLock(initialState: false)
    private static let newSessionID = "ui-fixture-new-session"

    /// TAL-1580: a hosted test's `delegation_status` (JSON) for the background tasks answer. Once set, the delegation has
    /// finished and the `/background` result is dismissed, so nothing is pinned and only the summary keeps Background Work
    /// reachable.
    static let backgroundDelegationStatus = OSAllocatedUnfairLock<Data?>(initialState: nil)

    /// TAL-1761: a hosted test's whole session detail answer (JSON), which it changes to show the server moving on.
    static let sessionDetail = OSAllocatedUnfairLock<Data?>(initialState: nil)

    static let fallbackCheck = OSAllocatedUnfairLock<Data?>(initialState: nil)

    /// TAL-1961: a hosted test's page of a scene's earlier rows (JSON), the answer to every `/api/session/anchor-scene` read.
    static let anchorScenePage = OSAllocatedUnfairLock<Data?>(initialState: nil)
    /// TAL-1975: the status that page answers with, so a hosted test can fail a read and then let the retry through.
    static let anchorScenePageStatus = OSAllocatedUnfairLock(initialState: 200)

    /// TAL-372: a running delegation and a finished `/background` task the server pins, until the task is dismissed.
    private static func backgroundTasks() -> [[String: Any]] {
        let finished = backgroundDelegationStatus.withLock { $0 } != nil
        let dismissed = finished || backgroundDismissed.withLock { $0 }
        return [
            ["task_id": "deleg-ui-1", "kind": "delegation", "status": finished ? "completed" : "running", "title": "Fix CI", "started_at": 2_000_000_010, "updated_at": 2_000_000_011,
             "completed_at": finished ? 2_000_000_011 : NSNull(),
             "result_available": false, "child_sessions": [["goal": "Fix CI", "session_id": "ui-fixture-session-1"]], "exit_code": NSNull(), "agents": NSNull(), "pinned": !finished, "dismissible": false,
             "active": !finished],
            ["task_id": "bg-ui", "kind": "background_command", "status": "completed", "title": "Summarize the repo", "started_at": 2_000_000_012, "updated_at": 2_000_000_013, "completed_at": 2_000_000_013,
             "result_available": true, "child_session_id": NSNull(), "exit_code": NSNull(), "agents": NSNull(), "pinned": !dismissed, "dismissible": !dismissed, "active": false]
        ]
    }

    /// A typed marker the user sent, a batched wakeup with its reply, and a wakeup whose reply was a silence marker, as
    /// the server marks them (TAL-371, TAL-460). TAL-372: a delegation row that shows its subagents' progress in place.
    private static var backgroundUpdateMessages: [[String: Any]] {
        [
            ["role": "user", "content": "Split the audit", "message_id": "split-user", "_ts": 1_999_999_990, "_turn_id": "split"],
            [
                "role": "assistant", "content": "Started three subagents.", "message_id": "split-reply", "_ts": 1_999_999_991, "_turn_id": "split",
                "_anchor_activity_scene": [
                    "version": "activity_scene_v1", "final_answer": "Started three subagents.",
                    "activity_rows": [[
                        "row_id": "tool:split-call", "order_index": 0, "role": "tool",
                        "tool": ["id": "split-call", "name": "delegate_task", "kind": "delegate", "target": "", "args": [:], "preview": NSNull(), "result": NSNull(),
                                 "done": true, "is_error": false, "duration": NSNull(), "cost_usd": NSNull(),
                                 "background": ["task_ids": ["split-1", "split-2"], "status": "completed", "agents": ["total": 3, "completed": 2, "failed": 1, "running": 0]]]
                    ]]
                ]
            ],
            ["role": "user", "content": "[ASYNC DELEGATION BATCH COMPLETE — typed] I typed this", "message_id": "typed-marker-user", "_ts": 2_000_000_000],
            ["role": "assistant", "content": "Noted.", "message_id": "typed-marker-reply", "_ts": 2_000_000_001],
            [
                "role": "user", "content": "[ASYNC DELEGATION BATCH COMPLETE — deleg_ui]\nDelegated result body.\n\n[IMPORTANT: Background process proc_ui completed (exit_code=1).]",
                "message_id": "wakeup-user", "_ts": 2_000_000_002, "_turn_id": "wake-ui",
                "_background_update": ["kind": "mixed", "attention": true, "count": 2, "summary": "ASYNC DELEGATION BATCH COMPLETE — deleg_ui", "review_state": "reviewed", "lines": [
                    ["kind": "agent", "status": "completed", "label": "Audit the fixture", "review_state": "reviewed"],
                    ["kind": "command", "status": "failed", "label": "make test", "exit_code": 1, "review_state": "failed"]
                ]]
            ],
            ["role": "assistant", "content": "The audit finished and the test run failed.", "message_id": "wakeup-reply", "_ts": 2_000_000_003, "_turn_id": "wake-ui", "_background_reply": true],
            [
                "role": "user", "content": "[IMPORTANT: Background process proc_quiet completed (exit_code=0).]",
                "message_id": "wakeup-quiet-user", "_ts": 2_000_000_004, "_turn_id": "wake-quiet",
                "_background_update": ["kind": "process", "attention": false, "count": 1, "summary": "IMPORTANT: Background process proc_quiet completed (exit_code=0).", "review_state": "reviewed", "lines": [
                    ["kind": "command", "status": "completed", "label": "./backup.sh", "exit_code": 0, "review_state": "reviewed"]
                ]]
            ],
            ["role": "assistant", "content": "[SILENT]", "message_id": "wakeup-quiet-reply", "_ts": 2_000_000_005, "_turn_id": "wake-quiet", "_background_reply": true, "_background_silent": true],
            ["role": "user", "content": "More results", "message_id": "review-states", "_ts": 2_000_000_006,
             "_background_update": ["kind": "delegation", "attention": false, "count": 3, "summary": "More results", "lines": [
                ["kind": "agent", "status": "completed", "label": "Waiting result", "review_state": "waiting"],
                ["kind": "agent", "status": "completed", "label": "Active review", "review_state": "reviewing"],
                ["kind": "agent", "status": "notice", "label": "Unknown result", "review_state": "unknown"]
             ]]],
            ["role": "user", "content": "Older server results", "message_id": "legacy-review-states", "_ts": 2_000_000_007,
             "_background_update": ["kind": "delegation", "attention": true, "count": 2, "summary": "Older server results", "lines": [
                ["kind": "agent", "status": "failed", "label": "Legacy failed goal"],
                ["kind": "agent", "status": "completed", "label": "Legacy completed goal"]
             ]]]
        ]
    }

    /// The original long-user crash case, or the same history with assistant Markdown and one full newest reply.
    private static var longBodyMessages: [[String: Any]] {
        let assistants = ProcessInfo.processInfo.arguments.contains("--ui-test-assistant-long-bodies")
        let collapseNewest = ProcessInfo.processInfo.arguments.contains("--ui-test-collapse-newest-body")
        return (0..<50).map { index in
            let isLong = assistants ? !index.isMultiple(of: 2) : index.isMultiple(of: 2)
            let role = index.isMultiple(of: 2) ? "user" : "assistant"
            guard isLong else {
                return ["role": role, "content": assistants ? "Short prompt \(index / 2 + 1)." : "Short reply \(index / 2 + 1).", "message_id": "long-body-\(assistants ? "user" : "reply")-\(index)", "_ts": 2_000_000_000 + index]
            }
            let line = assistants
                ? "Paragraph with a [reference](https://example.test/long/\(index)).\n\n```swift\nlet answer = 42\n```\n\n| Key | Value |\n| --- | --- |\n| State | Complete |\n\n"
                : "Delegated result line with details at https://example.test/long/\(index).\n"
            let length = index == 48 ? 100_000 : 20_000 + index * 600
            let content = "Long fixture body \(index / 2 + 1)\n" + String(repeating: line, count: length / line.count)
            var row: [String: Any] = ["role": role, "content": content, "message_id": "long-body-\(role)-\(index)", "_ts": 2_000_000_000 + index]
            if !assistants || index != 49 || collapseNewest {
                row["_display_truncated"] = true
                row["_display_excerpt"] = String(content.prefix(2_900))
            } else {
                row["_link_preview_url"] = "https://example.test/long/\(index)"
            }
            return row
        }
    }

    /// A `diff` and a `patch` block whose lines are tinted by prefix, and `log` and `text` blocks with
    /// the same prefixes that stay plain (TAL-447).
    private static var diffBlockMessages: [[String: Any]] {
        [
            ["role": "user", "content": "Show the change.", "message_id": "diff-blocks-user", "_ts": 2_000_000_000],
            [
                "role": "assistant",
                "content": """
                ```diff
                diff --git a/Fixture.swift b/Fixture.swift
                index 83db48f..bf269f4 100644
                --- a/Fixture.swift
                +++ b/Fixture.swift
                @@ -1,2 +1,3 @@ struct Fixture {
                 let unchanged = true
                -let fixtureRemoved = 1
                +let fixtureAdded = 2
                +
                ```

                ```patch
                @@ -4 +4 @@
                -patch fixture removed
                +patch fixture added
                ```

                ```log
                +log fixture line
                -log fixture line
                ```

                ```text
                +text fixture line
                ```
                """,
                "message_id": "diff-blocks-reply", "_ts": 2_000_000_001
            ]
        ]
    }

    /// A 24-line pasted prompt the server folds (TAL-452), between short replies.
    private static var longPromptMessages: [[String: Any]] {
        [
            ["role": "user", "content": "Short opening question.", "message_id": "long-prompt-opening", "_ts": 2_000_000_000],
            ["role": "assistant", "content": "Short opening reply.", "message_id": "long-prompt-opening-reply", "_ts": 2_000_000_001],
            [
                "role": "user", "content": (1...24).map { "Fixture prompt line \($0)" }.joined(separator: "\n"),
                "message_id": "long-prompt-user", "_ts": 2_000_000_002, "_collapsible": true
            ],
            ["role": "assistant", "content": "Read the whole prompt.", "message_id": "long-prompt-reply", "_ts": 2_000_000_003]
        ]
    }

    private static let previewDiagramSource = """
    flowchart LR
      Draft --> Review --> Ship
    """

    private static let previewDiagramImage = """
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 110">
      <path d="M102 55H135l-7-7m7 7-7 7 M222 55H255l-7-7m7 7-7 7" fill="none" stroke="#334155" stroke-width="2"/>
      <g fill="#dbeafe" stroke="#3b82f6">
        <rect x="18" y="35" width="84" height="40" rx="5"/>
        <rect x="138" y="35" width="84" height="40" rx="5"/>
        <rect x="258" y="35" width="84" height="40" rx="5"/>
      </g>
      <g fill="#172554" font-family="system-ui" font-size="16" text-anchor="middle">
        <text x="60" y="61">Draft</text><text x="180" y="61">Review</text><text x="300" y="61">Ship</text>
      </g>
    </svg>
    """

    static let previewSVGSource = """
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 100">
      <rect width="240" height="100" fill="#eff6ff"/>
      <circle cx="65" cy="50" r="30" fill="#2563eb"/>
      <path d="M116 74L158 25l46 49Z" fill="#0f766e"/>
    </svg>
    """

    static let invalidSVGSource = "<svg><path></svg>"
    static let invalidMermaidSource = "This is not a diagram."

    private static let previewFences = """
    SVG

    ```svg
    \(previewSVGSource)
    ```

    Mermaid

    ```mermaid
    \(previewDiagramSource)
    ```

    Invalid SVG

    ```svg
    \(invalidSVGSource)
    ```

    Invalid Mermaid

    ```mermaid
    \(invalidMermaidSource)
    ```
    """

    /// Mixed text-and-link content that pins deterministic long-press targets for
    /// the message-action interaction tests (TAL-49).
    /// TAL-186: a reply with images inside bold text, a list item, a quote and a link, and an audio file, in the
    /// server's shape: `content` as written, and `_display_content`, `_media` and the scene's display fields
    /// rewritten to `/api/media` URLs. Every image URL serves `transcriptMediaImage`.
    private static var transcriptMediaMessages: [[String: Any]] {
        let chart = "./api/media?path=%2Ffixture%2Fout%2Fchart.png&session_id=\(sessionID)"
        let audio = "./api/media?path=%2Ffixture%2Fout%2Fnarration.mp3&session_id=\(sessionID)"
        let content = """
        Here is the run:

        - MEDIA:/fixture/out/chart.png
        - **Before ![Chart](/fixture/out/chart.png) after**
        - Narration: MEDIA:/fixture/out/narration.mp3

        > MEDIA:/fixture/out/chart.png

        [![Linked chart](/fixture/out/chart.png)](https://example.invalid/chart)
        """
        let display = """
        Here is the run:

        - ![chart.png](\(chart))
        - **Before ![Chart](\(chart)) after**
        - Narration: [narration.mp3](\(audio))

        > ![chart.png](\(chart))

        [![Linked chart](\(chart))](https://example.invalid/chart)
        """
        let media: [[String: Any]] = [
            ["url": chart, "name": "chart.png", "mime": "image/png", "kind": "image"],
            ["url": audio, "name": "narration.mp3", "mime": "audio/mpeg", "kind": "audio"]
        ]
        return [
            ["role": "user", "content": "Plot the run", "message_id": "ui-fixture-media-user", "_turn_id": "media-turn", "_ts": 2_000_000_300],
            [
                "role": "assistant", "content": content, "message_id": "ui-fixture-media-reply", "_turn_id": "media-turn", "_ts": 2_000_000_301,
                "_display_content": display, "_media": media, "_link_preview_url": "https://example.invalid/chart",
                "_anchor_activity_scene": [
                    "version": "activity_scene_v1", "final_answer": content, "final_answer_display": display, "final_answer_media": media,
                    "terminal_state": "completed",
                    "activity_rows": [["row_id": "media-thinking", "order_index": 0, "role": "reasoning", "text": "Plot the run.", "titles": ["Plotting"]]]
                ] as [String: Any]
            ]
        ]
    }

    private static let transcriptMediaImage: Data = UIGraphicsImageRenderer(size: CGSize(width: 240, height: 140)).pngData { context in
        UIColor.systemTeal.setFill()
        context.fill(CGRect(x: 0, y: 0, width: 240, height: 140))
        UIColor.systemIndigo.setFill()
        for bar in 0..<6 {
            let height = CGFloat(30 + bar * 16)
            context.fill(CGRect(x: CGFloat(20 + bar * 36), y: 140 - height - 10, width: 24, height: height))
        }
    }

    private static let transcriptMediaAudio = silentWAV(samples: 4_000)
    private static let talkReplyAudio = silentWAV(samples: 48_000)

    /// 8 kHz mono silence as WAV, independent of the simulator's installed voices.
    private static func silentWAV(samples: Int) -> Data {
        var data = Data("RIFF".utf8)
        func append<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
        append(UInt32(36 + samples * 2))
        data.append(contentsOf: Array("WAVEfmt ".utf8))
        append(UInt32(16)); append(UInt16(1)); append(UInt16(1)); append(UInt32(8_000)); append(UInt32(16_000)); append(UInt16(2)); append(UInt16(16))
        data.append(contentsOf: Array("data".utf8))
        append(UInt32(samples * 2))
        data.append(Data(count: samples * 2))
        return data
    }

    private static var linkInteractionMessages: [[String: Any]] {
        [
            [
                "role": "user",
                "content": "Fixture link request",
                "message_id": "ui-fixture-link-user",
                "_ts": 2_000_000_100
            ],
            [
                "role": "assistant",
                "content": "FixturePlainLead \(String(repeating: "deterministic filler prose that makes this bubble tall. ", count: 12))"
                    + "[FixtureLinkTarget](https://example.invalid/fixture-link) FixturePlainTail"
                    + "\n\n## Lead [HeadingLink](https://example.invalid/heading-link)",
                "message_id": "ui-fixture-link-assistant",
                "_link_preview_url": "https://example.invalid/fixture-link",
                "_ts": 2_000_000_101
            ]
        ]
    }

    private static func chatSessionResponse(requestedID: String?) -> Data {
        if UITestChatScenario.current == .talk {
            return json(["session": talkSessionDetail(id: requestedID ?? sessionID)])
        }
        let state = chatState.snapshot()
        var detail = session(
            id: sessionID,
            title: state.settled && UITestChatScenario.current == .full
                ? "Deterministic Stream Complete"
                : sessionTitle
        )
        var messages: [[String: Any]] = []

        if state.started {
            messages.append([
                "role": "user",
                "content": "Run the deterministic fixture",
                "message_id": "ui-fixture-user",
                "_ts": 2_000_000_100
            ])
        }

        if state.settled, UITestChatScenario.current == .full {
            messages.append([
                "role": "assistant",
                "content": "Fixture opening. Fixture progress. Fixture finished.",
                "message_id": "ui-fixture-assistant",
                "_ts": 2_000_000_101,
                // As the server sends it: the rows under "Worked" exclude the answer, which rides in `final_answer`.
                "_anchor_activity_scene": [
                    "version": "activity_scene_v1",
                    "final_answer": "Fixture finished.",
                    "activity_rows": [
                        ["row_id": "prose-1", "order_index": 0, "role": "prose", "text": "Fixture opening."],
                        [
                            "row_id": "thinking-1",
                            "order_index": 1,
                            "role": "reasoning",
                            "text": "Inspect the fixture.",
                            "titles": ["Inspecting fixture"]
                        ],
                        ["row_id": "prose-2", "order_index": 2, "role": "prose", "text": "Fixture progress."],
                        [
                            "row_id": "tool:ui-fixture-tool",
                            "order_index": 3,
                            "role": "tool",
                            "tool": [
                                "id": "ui-fixture-tool",
                                "name": "fixture_tool",
                                "kind": "unknown",
                                "target": "",
                                "preview": "fixture result",
                                "result": "fixture result",
                                "done": true,
                                "is_error": false,
                                // TAL-331: a limited response clipped this result; `/api/session/tool-result` has it whole.
                                "result_truncated": true,
                                "result_chars": 26
                            ]
                        ],
                        // Prose on both sides keeps the edit its own row, not a group with the tool before it.
                        ["row_id": "prose-3", "order_index": 4, "role": "prose", "text": "Fixture edit."],
                        [
                            "row_id": "tool:ui-fixture-edit",
                            "order_index": 5,
                            "role": "tool",
                            "tool": [
                                "id": "ui-fixture-edit",
                                "name": "patch",
                                "kind": "write",
                                "target": "src/app.ts",
                                "preview": "{\"success\": true}",
                                "result": "{\"success\": true}",
                                "done": true,
                                "is_error": false,
                                // TAL-448: the server's counts cover the whole diff; the shown diff was cut.
                                "edit_diff": [
                                    "added": 2,
                                    "removed": 1,
                                    "diff": "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,4 @@\n import { run } from './run'\n-run(1)\n+run(2)\n+run(3)",
                                    "truncated": true,
                                    // TAL-604: that diff as the server parses it.
                                    "hunks": [[
                                        "header": "@@ -1,3 +1,4 @@", "old_start": 1, "new_start": 1, "new_end": 4,
                                        "additions": 2, "deletions": 1,
                                        "lines": [
                                            ["kind": "context", "old_line": 1, "new_line": 1, "text": " import { run } from './run'"],
                                            ["kind": "deletion", "old_line": 2, "new_line": NSNull(), "text": "-run(1)"],
                                            ["kind": "addition", "old_line": NSNull(), "new_line": 2, "text": "+run(2)"],
                                            ["kind": "addition", "old_line": NSNull(), "new_line": 3, "text": "+run(3)"]
                                        ]
                                    ]]
                                ]
                            ]
                        ]
                    ]
                ]
            ])
        } else if UITestFixtureEnvironment.hasCompanionTurn {
            // TAL-1478: a settled turn, its clipped tool row the page opens whole and its two changed files.
            messages.append(["role": "user", "content": "Write the demo files", "message_id": "ui-fixture-user", "_ts": 2_000_000_100])
            messages.append([
                "role": "assistant",
                "content": "Wrote the demo files.",
                "message_id": "ui-fixture-companion-turn",
                "_ts": 2_000_000_101,
                "_anchor_activity_scene": [
                    "version": "activity_scene_v1",
                    "final_answer": "Wrote the demo files.",
                    "expanded_by_default": true,
                    "file_changes": companionTurnFiles.map { ["path": $0, "action": "edited"] },
                    "activity_rows": [
                        ["row_id": "prose-1", "order_index": 0, "role": "prose", "text": "Checking the demo files."],
                        [
                            "row_id": "tool:ui-fixture-tool",
                            "order_index": 1,
                            "role": "tool",
                            "tool": [
                                "id": "ui-fixture-tool", "name": "fixture_tool", "kind": "unknown", "target": "",
                                "preview": "fixture result", "result": "fixture result", "done": true, "is_error": false,
                                "result_truncated": true, "result_chars": 26
                            ]
                        ]
                    ]
                ]
            ])
        } else if state.cancelled, UITestChatScenario.current == .controls {
            // As the server settles a stopped turn: the partial work, the steer it took, and the cancelled outcome.
            messages.append([
                "role": "assistant",
                "content": "",
                "message_id": "ui-fixture-cancelled",
                "_error": true,
                "_terminal_state": "cancelled",
                "_ts": 2_000_000_101,
                "_anchor_activity_scene": [
                    "version": "activity_scene_v1",
                    "final_answer": "",
                    "terminal_state": "cancelled",
                    "expanded_by_default": false,
                    "has_consumed_steering": true,
                    "activity_rows": [
                        ["row_id": "prose-1", "order_index": 0, "role": "prose", "text": "Waiting for control input."],
                        [
                            "row_id": "steering:ui-fixture-steer",
                            "order_index": 1,
                            "role": "steering",
                            "text": "Keep the fixture concise",
                            "steering": ["steer_id": "ui-fixture-steer", "consumed": true]
                        ]
                    ]
                ]
            ])
        }

        detail["messages"] = messages
        detail["message_count"] = messages.count
        detail["active_stream_id"] = state.started && !state.settled ? chatStreamID : NSNull()
        return json(["session": detail])
    }

    private static func talkSessionDetail(id: String) -> [String: Any] {
        var detail = session(id: id, title: sessionTitle)
        detail["messages"] = UITestTalkFixture.messages()
        return detail
    }

    /// TAL-1458: the companion fixture's files, in the order the shared `focus-path` fixture names them.
    static let companionFiles = ["Sources/Demo/Alpha.swift", "Sources/Demo/Beta.swift", "Sources/Demo/Gamma.swift", "Sources/Demo/Delta.swift"]

    private static var servesCompanionFiles: Bool {
        UITestChatScenario.current == .companion || UITestFixtureEnvironment.hasCompanionFocus
    }

    static func advanceCompanionRun() {
        chatState.advanceCompanion()
    }

    private static func companionFileResponse(_ url: URL) -> Data {
        let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "path" }?.value ?? ""
        let name = (path as NSString).lastPathComponent
        // Gamma, the session's own focus file, runs long enough to scroll (TAL-1540).
        let body = name == "Gamma.swift" ? (1...120).map { "let line\($0) = \($0)\n" }.joined() : ""
        let content = "// \(path)\n\(body)struct \((name as NSString).deletingPathExtension) {}\n"
        return json(["path": path, "name": name, "language": "swift", "lines": content.split(separator: "\n").count,
                     "content": content])
    }

    /// TAL-1478: the files the settled companion turn changed, each with a one-line diff naming its type.
    static let companionTurnFiles = [companionFiles[0], companionFiles[1]]

    private static func companionDiffResponse(_ url: URL) -> Data {
        let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "path" }?.value ?? ""
        let line = "struct \(((path as NSString).lastPathComponent as NSString).deletingPathExtension)Changed {}"
        return json(["diff": [
            "path": path, "kind": "unstaged", "binary": false, "too_large": false, "additions": 1, "deletions": 0,
            "diff": "+\(line)",
            "hunks": [["header": "@@ -0,0 +1 @@", "old_start": 0, "new_start": 1, "new_end": 1, "additions": 1, "deletions": 0,
                       "lines": [["kind": "addition", "text": line, "old_line": NSNull(), "new_line": 1]]]]
        ]])
    }

    private static func companionListResponse() -> Data {
        json(["path": ".", "entries": companionFiles.map { ["name": ($0 as NSString).lastPathComponent, "path": $0, "type": "file", "size": 32] }])
    }

    static func session(id: String, title: String, overrides: [String: Any] = [:]) -> [String: Any] {
        let noPlace = ProcessInfo.processInfo.arguments.contains("--ui-test-chat-without-place")
        let renamedTitle = renamedSessions.withLock { $0[id] }
        var value: [String: Any] = [
            "session_id": id,
            "title": renamedTitle ?? title,
            "message_count": 48,
            "last_message_at": 2_000_000_000,
            "sort_ts": 2_000_000_000,
            "workspace": noPlace ? NSNull() : "/fixture",
            "workspace_name": noPlace ? NSNull() : "Fixture Workspace",
            "place_label": noPlace ? NSNull() : "Fixture Workspace",
            "focus_path": id == sessionID && UITestFixtureEnvironment.hasCompanionFocus ? companionFiles[2] : NSNull(),
            "model": "fixture-model",
            "model_provider": "fixture-provider",
            "model_option_id": overrides["model"] ?? "fixture-model",
            "profile": noPlace ? NSNull() : "fixture-profile",
            "archived": false,
            // Every row action gate the server ships (TAL-723); a row without one offers nothing.
            "can_pin": true,
            "can_archive": true,
            "can_delete": true,
            "can_duplicate": true,
            "can_branch": true,
            "confirms_deep_truncate": true,
            "enabled_toolsets": sessionToolsets.withLock { $0 }.map { $0 as Any } ?? NSNull()
        ]
        if renamedTitle != nil { value["updated_at"] = 2_000_000_001 }
        for key in ["model", "model_provider", "workspace", "enabled_toolsets"] {
            if let override = overrides[key] { value[key] = override }
        }
        return value
    }

    /// One live source with a session window the sidebar shows (75% remaining) and a weekly window, both with the
    /// server pace and forecast Insights renders (TAL-1750).
    private static func providerQuotasResponse() -> Data {
        let iso = ISO8601DateFormatter()
        let now = Date()
        let stamp = { (offset: TimeInterval) in iso.string(from: now.addingTimeInterval(offset)) }
        let computedAt = stamp(-120)
        let sessionReset = stamp(3 * 3600)
        let weeklyReset = stamp(2.5 * 86_400)
        return json([
            "version": 1,
            "scope_id": "ui-fixture-scope",
            "profile_id": "ui-fixture-profile",
            "active_provider": "fixture-provider",
            "computed_at": computedAt,
            "sources": [[
                "source_id": "ui-fixture-source",
                "provider_id": "fixture-provider",
                "provider_label": "Fixture Provider",
                "account_label": "Fixture Account",
                "is_active_provider": true,
                "supported": true,
                "status": "available",
                "plan": "Pro",
                "fetched_at": computedAt,
                "session_window_index": 0,
                "weekly_window_index": 1,
                "pace_window_index": 1,
                "urgency": ["remaining": "healthy", "pace": "healthy"],
                "windows": [[
                    "label": "Session",
                    "window_seconds": 18_000,
                    "used_percent": 25,
                    "remaining_percent": 75,
                    "reset_at": sessionReset,
                    "urgency": ["remaining": "healthy", "pace": "healthy"],
                    "pace": [
                        "expected_remaining_percent": 60, "pace_delta_percent": 15, "burn_rate": 0.62, "minutes_to_reset": 180,
                        "projected_minutes_to_empty": 540, "elapsed_minutes": 120, "valid_until": sessionReset, "status": "under"
                    ],
                    "forecast": ["outcome": "safe", "budget_unit": "hour", "budget_percent": 25, "depletion_margin_minutes": 360]
                ], [
                    "label": "Weekly",
                    "window_seconds": 604_800,
                    "used_percent": 70,
                    "remaining_percent": 30,
                    "reset_at": weeklyReset,
                    "urgency": ["remaining": "warning", "pace": "warning"],
                    "pace": [
                        "expected_remaining_percent": 36, "pace_delta_percent": -6, "burn_rate": 1.1, "minutes_to_reset": 3600,
                        "projected_minutes_to_empty": 3270, "elapsed_minutes": 6480, "valid_until": weeklyReset, "status": "over"
                    ],
                    "forecast": ["outcome": "warning", "budget_unit": "day", "budget_percent": 12, "depletion_margin_minutes": -330]
                ]]
            ]]
        ])
    }

    /// Thirty days of synthetic usage, so the analytics charts have a series to draw. A `start` and `end` pair serves
    /// those days as a custom range (TAL-1118).
    private static func insightsResponse(_ url: URL) -> Data {
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func value(_ name: String) -> String? { query.first { $0.name == name }?.value }
        let calendar = Calendar(identifier: .gregorian)
        let today = calendar.startOfDay(for: Date())
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.dateFormat = "yyyy-MM-dd"
        let picked = [value("start"), value("end")].compactMap { $0.flatMap(formatter.date(from:)) }.sorted()
        let custom = picked.count == 2
        let last = custom ? picked[1] : today
        let days = custom ? (calendar.dateComponents([.day], from: picked[0], to: last).day ?? 0) + 1 : Int(value("days") ?? "") ?? 30
        let series: [[String: Any]] = (0..<days).reversed().map { offset in
            let input = 12_000 + (offset * 7_919) % 90_000
            let output = 2_000 + (offset * 3_571) % 20_000
            return [
                "date": formatter.string(from: calendar.date(byAdding: .day, value: -offset, to: last)!),
                "input_tokens": input, "output_tokens": output, "cache_read_tokens": input / 2,
                "sessions": 1 + (offset * 5) % 7, "cost": Double(input + output) / 1_000_000 * 3,
            ]
        }
        let input = series.reduce(0) { $0 + ($1["input_tokens"] as! Int) }
        let output = series.reduce(0) { $0 + ($1["output_tokens"] as! Int) }
        let sessions = series.reduce(0) { $0 + ($1["sessions"] as! Int) }
        let cost = series.reduce(0.0) { $0 + ($1["cost"] as! Double) }
        return json([
            "period_days": days,
            "range": [
                "mode": custom ? "custom" : "preset", "through_now": !custom, "today": formatter.string(from: today),
                "start_date": series.first?["date"] ?? "", "end_date": series.last?["date"] ?? "",
                "timezone": "UTC", "bucket": "day", "fallback_reason": NSNull(), "adjustments": [String](),
            ] as [String: Any],
            "total_sessions": sessions, "total_messages": sessions * 9,
            "total_input_tokens": input, "total_output_tokens": output, "total_tokens": input + output,
            "total_cache_read_tokens": input / 2, "total_cache_hit_percent": 50, "total_cost": cost,
            "models": [
                ["model": "fixture-model", "sessions": sessions - 3, "input_tokens": input - 40_000, "output_tokens": output - 9_000,
                 "total_tokens": input + output - 49_000, "cache_read_tokens": input / 2, "cache_hit_percent": 52.5,
                 "cost": cost * 0.8, "session_share": 80, "token_share": 84, "cost_share": 80],
                ["model": "fixture-small", "sessions": 3, "input_tokens": 40_000, "output_tokens": 9_000, "total_tokens": 49_000,
                 "cache_read_tokens": 0, "cache_hit_percent": 0, "cost": cost * 0.2, "session_share": 20, "token_share": 16, "cost_share": 20],
            ],
            "daily_tokens": series,
            "activity_by_day": ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].enumerated().map { ["day": $0.element, "sessions": [4, 9, 6, 7, 5, 2, 1][$0.offset]] },
            "activity_by_hour": (0..<24).map { ["hour": $0, "sessions": $0 >= 9 && $0 <= 18 ? 3 + ($0 * 7) % 5 : 0] },
        ])
    }

    /// TAL-388: one pinned slot, one saved model the catalog no longer lists, and the rest on Auto.
    private static func settingsModelPickerResponse(_ url: URL) -> [String: Any] {
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func value(_ name: String) -> String { query.first { $0.name == name }?.value ?? "" }
        let state = modelPreferences.withLock { $0 }
        let providers = [("fixture-provider", "Fixture Provider"), ("openrouter", "OpenRouter")]
        let groups: [[String: Any]] = providers.compactMap { provider, label in
            guard value("provider").isEmpty || value("provider") == provider else { return nil }
            let ids = provider == "fixture-provider" ? ["fixture-model", "fixture-alternative"] : ["fixture-model"]
            let models: [[String: Any]] = ids.compactMap { bare in
                let favorite = state.favorites[provider]?.contains(bare) == true
                let hidden = state.hidden[provider]?.contains(bare) == true
                let id = provider == "fixture-provider" ? bare : "@openrouter:\(bare)"
                let name = bare == "fixture-model" ? "Fixture Model" : "Fixture Alternative"
                let needle = value("q").lowercased()
                guard (value("show_hidden") == "true" || !hidden), (value("favorites") != "true" || favorite),
                      needle.isEmpty || [id, name, label].contains(where: { $0.lowercased().contains(needle) }) else { return nil }
                return ["id": id, "label": name, "provider_id": provider, "bare_id": bare,
                        "favorite": favorite, "hidden": hidden, "preferences_editable": true]
            }
            return models.isEmpty ? nil : ["provider": label, "provider_id": provider, "models": models, "model_count": models.count]
        }
        func identities(_ values: [String: Set<String>]) -> [[String: String]] {
            values.keys.sorted().flatMap { provider in (values[provider] ?? []).sorted().map { ["provider_id": provider, "model": $0] } }
        }
        return ["profile": "fixture-profile", "preferences_supported": true,
                "default_model": "fixture-model", "default_option_id": "fixture-model", "active_provider": "fixture-provider",
                "groups": groups, "providers": providers.map { ["id": $0.0, "label": $0.1] },
                "favorites": identities(state.favorites), "hidden_models": identities(state.hidden),
                "favorite_models": identities(state.favorites).map { favorite -> [String: Any] in
                    let provider = favorite["provider_id"]!, model = favorite["model"]!
                    return ["id": provider == "fixture-provider" ? model : "@\(provider):\(model)",
                            "label": model == "fixture-model" ? "Fixture Model" : "Fixture Alternative",
                            "provider_id": provider, "bare_id": model, "favorite": true, "preferences_editable": true]
                },
                "visible_favorite_models": groups.flatMap { $0["models"] as? [[String: Any]] ?? [] }.filter { $0["favorite"] as? Bool == true },
                "total_count": groups.reduce(0) { $0 + ($1["model_count"] as? Int ?? 0) }]
    }

    private static func auxiliaryModelsResponse() -> [String: Any] {
        let slots: [(String, String, String)] = [
            ("vision", "Vision", "image/screenshot analysis"), ("web_extract", "Web extract", "web page summarization"),
            ("compression", "Compression", "context summarization"), ("approval", "Approval", "smart command approval"),
            ("mcp", "MCP", "MCP tool reasoning"), ("title_generation", "Title generation", "session titles"),
            ("skills_hub", "Skills hub", "skills search/install"), ("curator", "Curator", "skill-usage review pass"),
            ("kanban_decomposer", "Kanban decomposer", "task decomposition"), ("profile_describer", "Profile describer", "profile summaries"),
            ("triage_specifier", "Triage specifier", "issue/task triage specs"),
        ]
        let tasks: [[String: Any]] = slots.map { task, label, description in
            var row: [String: Any] = [
                "task": task, "label": label, "description": description, "provider": "auto", "model": "",
                "is_auto": true, "value_label": "Fixture Model", "provider_label": "Fixture Provider",
                "selected_option_id": NSNull(), "in_catalog": true,
                "reasoning": ["saved": NSNull(), "effective": "medium", "inherited": true,
                              "default_source": "provider", "options": ["low", "medium", "high", "none"], "unavailable": NSNull()],
            ]
            if task == "title_generation" {
                row.merge(["provider": "fixture-provider", "model": "fixture-model", "is_auto": false, "selected_option_id": "fixture-model"]) { $1 }
            } else if task == "vision" {
                row.merge(["provider": "openrouter", "model": "legacy/vision-model", "is_auto": false, "value_label": "legacy/vision-model", "provider_label": "OpenRouter", "in_catalog": false]) { $1 }
            }
            if let saved = auxiliarySelections.withLock({ $0[task] ?? $0["__reset__"] }) {
                if let model = saved.model {
                    row.merge(["provider": saved.provider ?? "auto", "model": model, "is_auto": model.isEmpty,
                               "value_label": model.isEmpty ? "Fixture Model" : model,
                               "provider_label": saved.provider ?? "Fixture Provider", "in_catalog": true,
                               "selected_option_id": model.isEmpty ? NSNull() : model as Any]) { $1 }
                }
                if saved.writesReasoning, var reasoning = row["reasoning"] as? [String: Any] {
                    if let effort = saved.effort { reasoning["saved"] = effort }
                    else { reasoning["saved"] = NSNull() }
                    reasoning["effective"] = saved.effort ?? "medium"
                    reasoning["inherited"] = saved.effort == nil
                    row["reasoning"] = reasoning
                }
            }
            return row
        }
        return ["main": ["provider": "fixture-provider", "model": "fixture-model"], "tasks": tasks]
    }

    static func json(_ object: Any) -> Data {
        try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    }

    static func requestJSON(_ request: URLRequest) -> [String: Any] {
        guard let body = requestBody(request),
              let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
        else { return [:] }
        return object
    }

    /// `URLSession` hands `URLProtocol` a body stream instead of `httpBody` for the panel
    /// and chat mutations, so a fixture that only read `httpBody` saw every POST as empty.
    private static func requestBody(_ request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: buffer.count)
            guard read > 0 else { break }
            data.append(buffer, count: read)
        }
        return data.isEmpty ? nil : data
    }

    private func startScriptedChatStream(url: URL) {
        Self.answeredPaths.withLock { $0.append(url.path) }
        let response = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/event-stream"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)

        let stub = OSAllocatedUnfairLock(uncheckedState: self)
        DispatchQueue.global(qos: .userInitiated).async {
            stub.withLockUnchecked { $0 }.runChatScript()
        }
    }

    private func runChatScript() {
        guard let scenario = UITestChatScenario.current else { return }
        switch scenario {
        case .clarification, .batchClarification:
            let steps: [[String: Any]] = scenario == .batchClarification ? [
                ["qid": "q0", "question": "What sounds best for a quiet evening?", "choices": ["A movie", "A book", "A game", "Some music"], "multi_select": false],
                ["qid": "q1", "question": "Which drinks?", "choices": ["Tea", "Water"], "multi_select": true]
            ] : [
                ["qid": "q0", "question": "Which answer should continue?", "choices": ["Use the deterministic path"], "multi_select": false]
            ]
            send(events: [("clarify", [
                "clarify_id": "ui-fixture-draft-clarify",
                "session_id": Self.sessionID,
                "steps": steps
            ])])
            wait { $0.clarificationWasAnswered }
            guard !isStopped else { return }
            Self.chatState.settle()
            let answers = Self.chatState.receivedClarificationAnswers()
            var answer = answers["q0"] as? String ?? ""
            if scenario == .batchClarification {
                answer += " | " + (answers["q1"] as? [String] ?? []).joined(separator: ", ")
            }
            send(events: [
                ("token", ["text": "Agent received: \(answer)"]),
                ("done", [:]), ("stream_end", [:])
            ])
            finish()
        case .talk:
            UITestTalkFixture.streamAnswer { send(events: $0) }
            let id = UITestTalkFixture.currentSessionID ?? Self.sessionID
            send(events: [("done", ["session": Self.talkSessionDetail(id: id)]), ("stream_end", [:])])
            finish()
        case .connection:
            send(events: [("connect_card", Self.connectionOperationFixture())])
            while !isStopped, !Self.connectionOperationIsSettled {
                Thread.sleep(forTimeInterval: 0.02)
            }
            guard !isStopped else { return }
            Self.chatState.settle()
            send(events: [
                ("connect_card", Self.connectionOperationFixture()),
                ("token", ["text": "Agent continued"]),
                ("done", [:]), ("stream_end", [:])
            ])
            finish()
        case .skillSecret:
            send(events: [("clarify", [
                "clarify_id": "ui-fixture-skill-secret",
                "session_id": Self.sessionID,
                "steps": [],
                "vault": [
                    "kind": "skill_secret",
                    "hint": "Enter the test key",
                    "skill": ["env_var": "EXAMPLE_API_KEY", "skill_name": "example", "help": "https://example.com/keys", "required_for": "example setup"],
                    "fields": [["key": "secret", "secure": true]],
                    "timeout_at": Date().timeIntervalSince1970 + 300
                ]
            ])])
            wait { $0.clarificationWasAnswered }
            guard !isStopped else { return }
            Self.chatState.settle()
            // The Agent reports the outcome; the answer itself never comes back.
            let saved = Self.chatState.receivedClarificationAnswers().isEmpty ? "Skipped" : "Saved"
            send(events: [
                ("token", ["text": "Agent setup: \(saved) EXAMPLE_API_KEY"]),
                ("done", [:]), ("stream_end", [:])
            ])
            finish()
        case .full:
            send(events: [
                ("token", ["text": "Fixture opening."]),
                ("reasoning", ["text": "Inspect the fixture.", "titles": ["Inspecting fixture"]]),
                ("token", ["text": " Fixture progress."]),
                ("tool", [
                    "event_type": "tool.started",
                    "name": "fixture_tool",
                    "preview": "fixture input",
                    "args": ["target": "synthetic"],
                    "id": "ui-fixture-tool"
                ]),
                ("approval", [
                    "approval_id": "ui-fixture-approval",
                    "head_id": UITestFixtureURLProtocol.approvalHeadID,
                    "command": "fixture-tool --synthetic",
                    "description": "Allow the deterministic fixture to continue."
                ].merging(Self.ownerApprovalChoices) { $1 })
            ])
            wait { $0.approvalWasAnswered }
            guard !isStopped else { return }
            send(events: [
                ("tool_complete", [
                    "event_type": "tool.completed",
                    "name": "fixture_tool",
                    "preview": "fixture result",
                    "duration": 0.1,
                    "id": "ui-fixture-tool"
                ]),
                ("token", ["text": " Fixture finished."])
            ])
            if ProcessInfo.processInfo.arguments.contains(UITestFixtureLaunch.approvalBadgeArgument) {
                Self.chatState.settle()
                send(events: [("done", [:]), ("stream_end", [:])])
                finish()
                return
            }
            send(events: [
                ("clarify", [
                    "clarify_id": "ui-fixture-clarify",
                    "session_id": Self.sessionID,
                    "steps": [["qid": "q0", "question": "Which deterministic path should continue?", "choices": ["Use the deterministic path"], "multi_select": false]]
                ])
            ])
            wait { $0.clarificationWasAnswered }
            guard !isStopped else { return }
            Self.chatState.settle()
            send(events: [
                ("title", ["session_id": Self.sessionID, "title": "Deterministic Stream Complete"]),
                ("metering", [
                    "session_id": Self.sessionID,
                    "tokens_per_second": 12.5,
                    "tps_available": true,
                    "estimated": false
                ]),
                ("done", [:]),
                ("stream_end", [:])
            ])
            finish()
        case .pendingSteers:
            // TAL-831: the Agent's notices arrive on the stream, and its clear follows the steer's edit.
            if UITestFixtureEnvironment.hasSessionNotices {
                send(events: [("notices", ["session_id": Self.sessionID, "notices": UITestFixtureEnvironment.sessionNotices()])])
            }
            send(events: [
                ("token", ["text": "Working on the backup."]),
                ("steer_pending", [
                    "steer_id": Self.pendingSteerID,
                    "text": Self.pendingSteerText,
                    "submitted_at": 2_000_000_050,
                    "state": "pending",
                    "actions": ["edit": true, "cancel": true, "send_now": true]
                ]),
                // The server offers no Send now for this one, so the App shows none.
                ("steer_pending", [
                    "steer_id": "steer-ui-fixture-web-2",
                    "text": "Skip the cache",
                    "submitted_at": 2_000_000_051,
                    "state": "pending",
                    "actions": ["edit": true, "cancel": true, "send_now": false]
                ])
            ])
            wait { $0.steerWithdrawnID != nil || $0.wasCancelled }
            guard !isStopped else { return }
            if let steerID = Self.chatState.steerWithdrawnIDSnapshot() {
                send(events: [("steer_withdrawn", ["steer_id": steerID, "reason": "edit", "text": Self.pendingSteerText])])
            }
            if UITestFixtureEnvironment.hasSessionNotices {
                send(events: [("notices", ["session_id": Self.sessionID, "notices": UITestFixtureEnvironment.sessionNotices(clearingWarning: true)])])
            }
            wait { $0.wasCancelled }
            guard !isStopped else { return }
            send(events: [("cancel", [:])])
            finish()
        case .companion:
            // Alpha, then Beta, then Delta, each written once the test releases the step before it.
            for (step, path) in [Self.companionFiles[0], Self.companionFiles[1], Self.companionFiles[3]].enumerated() {
                if step > 0 { wait { $0.companionStepsReleased >= step } }
                guard !isStopped else { return }
                let name = (path as NSString).lastPathComponent
                let id = "ui-fixture-write-\(step)"
                send(events: [
                    ("token", ["text": step == 0 ? "Writing \(name)." : " Writing \(name)."]),
                    ("tool", ["event_type": "tool.started", "name": "write_file", "args": ["path": path], "kind": "write", "target": path, "focus_path": path, "id": id]),
                    ("tool_complete", ["event_type": "tool.completed", "name": "write_file", "duration": 0.1, "id": id, "edit_diff": [
                        "added": 1, "removed": 0, "diff": "+struct Fixture {}", "truncated": false,
                        "hunks": [["header": "@@ -0,0 +1 @@", "old_start": 0, "new_start": 1, "new_end": 1, "additions": 1, "deletions": 0,
                                   "lines": [["kind": "addition", "text": "struct Fixture {}", "old_line": NSNull(), "new_line": 1]]]]
                    ]])
                ])
            }
            wait { $0.companionStepsReleased >= 3 }
            guard !isStopped else { return }
            Self.chatState.settle()
            send(events: [("done", [:]), ("stream_end", [:])])
            finish()
        case .controls:
            let showsPromptReading = ProcessInfo.processInfo.arguments.contains("--ui-test-chat-prompt-reading")
            if ProcessInfo.processInfo.arguments.contains("--ui-test-chat-warnings") {
                send(events: [("warning", ["type": "fallback", "message": "⚠️ custom stream drop — attempt 1/3 dropped, reconnecting"])])
            }
            send(events: [("token", ["text": "Waiting for control input."])])
            if showsPromptReading {
                send(events: [("run_status", ["session_id": Self.sessionID, "status": ["phase": "prompt_reading", "progress_percent": 42]])])
            }
            wait { $0.acceptedSteerID != nil || $0.wasCancelled }
            guard !isStopped else { return }
            if let steerID = Self.chatState.snapshot().steerID {
                if ProcessInfo.processInfo.arguments.contains("--ui-test-chat-warnings") {
                    send(events: [("warning", ["type": "fallback", "message": "❌ Could not open a stream to provider.invalid after 3 attempts; the endpoint looks unreachable — try again in a moment."])])
                }
                send(events: [("steer_consumed", [
                    "session_id": Self.sessionID,
                    "stream_id": Self.chatStreamID,
                    "steer_id": steerID,
                    "text": "Keep the fixture concise"
                ])])
            }
            if showsPromptReading {
                send(events: [("run_status", ["session_id": Self.sessionID, "status": ["phase": "prompt_reading", "progress_percent": NSNull()]])])
            }
            wait { $0.wasCancelled }
            guard !isStopped else { return }
            if showsPromptReading {
                send(events: [("run_status", ["session_id": Self.sessionID, "status": NSNull()])])
            }
            send(events: [("cancel", [:])])
            finish()
        }
    }

    private func wait(until predicate: @escaping (UITestChatFixtureState) -> Bool) {
        Self.chatState.wait(until: predicate, stopped: { [weak self] in self?.isStopped != false }) { [weak self] in
            guard let self, !self.isStopped else { return }
            self.client?.urlProtocol(self, didLoad: Data(": fixture heartbeat\n\n".utf8))
        }
    }

    var isStopped: Bool {
        lifecycleLock.withLock { stopped } || startedGeneration != Self.generation.withLock { $0 }
    }

    private func send(events: [(String, [String: Any])]) {
        guard !isStopped else { return }
        let data = events.reduce(into: Data()) { result, event in
            let payload = Self.json(event.1)
            result.append(Data("event: \(event.0)\ndata: ".utf8))
            result.append(payload)
            result.append(Data("\n\n".utf8))
        }
        client?.urlProtocol(self, didLoad: data)
    }

    private func finish() {
        guard !isStopped else { return }
        client?.urlProtocolDidFinishLoading(self)
    }
}
#endif

/// TAL-2859: the fixture profile's speaking voice.
private struct FixtureSpeechVoice: Sendable {
    var provider = "elevenlabs"
    var keySet = true
    var voiceID = "fixture-voice-1"
    var voiceName: String? = "Fixture Narrator"
    var modelID = "eleven_flash_v2_5"
}
