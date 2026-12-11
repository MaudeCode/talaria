import Foundation
import Observation

/// The voice control screen's states (TAL-2269). CarPlay keeps at most five per template.
public enum CarPlayVoiceState: String, CaseIterable, Sendable {
    case listening, thinking, speaking, paused, ended

    public var title: String {
        switch self {
        case .listening: TalkModeState.listening.title
        case .thinking: TalkModeState.thinking.title
        case .speaking: TalkModeState.speaking.title
        case .paused: String(localized: "Paused")
        case .ended: String(localized: "Talk mode ended")
        }
    }

    /// The state's action buttons; CarPlay shows at most two.
    public var actions: [CarPlayAction] {
        switch self {
        case .listening, .thinking, .speaking: [.mute, .end]
        case .paused: [.resume, .end]
        case .ended: [.talk]
        }
    }
}

/// What the car's buttons, rows and screens report back.
public enum CarPlayAction: Equatable, Sendable {
    case mute, resume, end, talk, openChats
    case selectChat(String)
    case dismissAlert
    /// The voice control screen is on top again, such as after Back from Chats.
    case voiceControlShown

    public var title: String {
        switch self {
        case .mute: String(localized: "Mute")
        case .resume: String(localized: "Resume")
        case .end: String(localized: "End")
        case .talk: String(localized: "Talk")
        case .openChats: String(localized: "Chats")
        case .dismissAlert: String(localized: "Dismiss")
        case .selectChat, .voiceControlShown: ""
        }
    }
}

/// One of the server's chats, as the Chats list shows it.
public struct CarPlayChatRow: Equatable, Sendable {
    public let id: String
    public let title: String

    public init(id: String, title: String) {
        self.id = id
        self.title = title
    }
}

/// The templates CarPlay Talk mode uses, each one the voice-based conversational category allows.
public enum CarPlayTemplate: Equatable, Sendable {
    /// The root: Talk mode's voice control screen, with Chats as its leading navigation button.
    case voiceControl
    case chats([CarPlayChatRow])
    /// Dismiss is its only action.
    case alert(String)

    public enum Kind: Sendable {
        case voiceControl, list, alert
    }

    public var kind: Kind {
        switch self {
        case .voiceControl: .voiceControl
        case .chats: .list
        case .alert: .alert
        }
    }
}

/// The car's screen: `CPInterfaceController` in the App, a recorder in tests.
@MainActor
public protocol CarPlayInterfaceControlling: AnyObject {
    /// The coordinator's handler for every button, row and appearance.
    var onAction: (@MainActor (CarPlayAction) -> Void)? { get set }
    /// Templates on the navigation stack, the root included.
    var depth: Int { get }
    func setRoot(_ template: CarPlayTemplate)
    func push(_ template: CarPlayTemplate)
    func popToRoot()
    func present(_ template: CarPlayTemplate)
    func dismissPresented()
    func show(_ state: CarPlayVoiceState)
    /// Resume beside Chats in the navigation bar, while a muted Talk mode still thinks or speaks: CarPlay keeps five
    /// voice control states, so those states keep their Mute (TAL-3135).
    func offerResume(_ offered: Bool)
}

/// A chat Talk mode talks in from the car, with its own capture.
@MainActor
public struct CarPlayTalkChat {
    public let conversation: any TalkConversation
    public let recognizer: any TalkRecognizing

    public init(conversation: any TalkConversation, recognizer: any TalkRecognizing) {
        self.conversation = conversation
        self.recognizer = recognizer
    }
}

/// The signed-in server's chats.
@MainActor
public protocol CarPlayChatSource: AnyObject {
    /// A new chat whose session starts with its first spoken turn; nil when no server is signed in.
    func newChat() -> CarPlayTalkChat?
    /// The chat a Chats row continues, once the server confirms its access; nil when it cannot open.
    func chat(id: String) async -> CarPlayTalkChat?
    /// The server's chats in the server's order.
    func chats() async throws -> [CarPlayChatRow]
}

/// Talk mode on the car's screen (TAL-2269): launch starts it in a new chat, the voice control screen follows its
/// state, Chats continues another chat, and an approval or a clarification pauses it with a Dismiss-only alert. The
/// conversation itself is `TalkModeController`'s.
@MainActor
public final class CarPlayTalkCoordinator {
    /// The root, Chats and nothing deeper (CarPlay allows three).
    public static let maximumDepth = 3

    static var attentionNotice: String {
        String(localized: "Talaria needs your answer. Finish it on your iPhone when you're parked.")
    }

    private let talk: TalkModeController
    private let source: any CarPlayChatSource
    private var interface: (any CarPlayInterfaceControlling)?
    /// The chat the car talks in; Talk mode holds its conversation weakly.
    private var current: CarPlayTalkChat?
    /// Bumped by every connect and disconnect, so a callback from an earlier connection changes nothing.
    private var connection = 0
    /// Loading the chats list or the chat a row continues.
    private var load: Task<Void, Never>?
    /// Chats muted Talk mode, so the voice control screen unmutes it when it returns.
    private var mutedForChats = false
    private var shownState: CarPlayVoiceState?
    private var resumeOffered = false
    private var alert: AlertReason?
    /// The driver dismissed this pause's alert; the next pause shows it again.
    private var attentionDismissed = false
    private var talkWasOwn = false
    /// The last device-voice notice the car showed (TAL-3086).
    private var shownNoticeID: Int?

    private enum AlertReason { case attention, notice }

    public init(talk: TalkModeController, source: any CarPlayChatSource) {
        self.talk = talk
        self.source = source
    }

    // MARK: - Connection

    /// The car connected: the voice control screen shows and Talk mode starts in a new chat.
    public func connect(_ interface: any CarPlayInterfaceControlling) {
        disconnect()
        connection += 1
        let connection = connection
        self.interface = interface
        interface.onAction = { [weak self] action in
            guard let self, self.connection == connection else { return }
            self.perform(action)
        }
        interface.setRoot(.voiceControl)
        startNewChat()
        observeTalk(connection)
    }

    /// The car went away: Talk mode ends, releasing recording, playback and the speech stream.
    public func disconnect() {
        guard let interface else { return }
        connection += 1
        interface.onAction = nil
        self.interface = nil
        load?.cancel()
        load = nil
        if ownsTalk { talk.end(.ended) }
        current = nil
        mutedForChats = false
        shownState = nil
        resumeOffered = false
        alert = nil
        attentionDismissed = false
        talkWasOwn = false
        shownNoticeID = nil
    }

    // MARK: - Actions

    private func perform(_ action: CarPlayAction) {
        switch action {
        case .mute:
            if ownsTalk, !talk.isMuted { talk.toggleMute() }
        case .resume:
            if ownsTalk, talk.isMuted { talk.toggleMute() }
        case .end:
            if ownsTalk { talk.end(.ended) }
        case .talk:
            startNewChat()
        case .openChats:
            openChats()
        case .selectChat(let id):
            continueChat(id)
        case .dismissAlert:
            guard let shown = alert else { return }
            attentionDismissed = shown == .attention
            alert = nil
            interface?.dismissPresented()
        case .voiceControlShown:
            guard mutedForChats else { return }
            mutedForChats = false
            if ownsTalk, talk.isMuted { talk.toggleMute() }
        }
        render()
    }

    private func startNewChat() {
        guard let chat = source.newChat() else {
            return presentNotice(String(localized: "Sign in to Talaria on your iPhone first."))
        }
        start(chat)
    }

    private func continueChat(_ id: String) {
        guard load == nil else { return }
        let connection = connection
        let source = source
        load = Task { [weak self] in
            let chat = await source.chat(id: id)
            guard let self, self.connection == connection, !Task.isCancelled else { return }
            self.load = nil
            guard let chat else { return self.presentNotice(String(localized: "Couldn't open that chat.")) }
            self.mutedForChats = false
            self.interface?.popToRoot()
            self.start(chat)
        }
    }

    private func start(_ chat: CarPlayTalkChat) {
        current = chat
        talk.start(in: chat.conversation, recognizer: chat.recognizer, attentionNotice: Self.attentionNotice)
        render()
    }

    /// Loads the server's chats, then shows them; recording stops while the list is on screen.
    private func openChats() {
        // Chats opens from the root only, so the list sits at depth 2.
        guard let interface, interface.depth == 1, load == nil else { return }
        let connection = connection
        let source = source
        load = Task { [weak self] in
            let rows = try? await source.chats()
            guard let self, self.connection == connection, !Task.isCancelled else { return }
            self.load = nil
            guard let rows else { return self.presentNotice(String(localized: "Couldn't load your chats.")) }
            guard let interface = self.interface, interface.depth == 1 else { return }
            if self.ownsTalk, !self.talk.isMuted, !self.talk.isPausedForAttention {
                self.talk.toggleMute()
                self.mutedForChats = true
            }
            interface.push(.chats(rows))
            self.render()
        }
    }

    private func presentNotice(_ text: String) {
        guard let interface else { return }
        alert = .notice
        interface.present(.alert(text))
        render()
    }

    // MARK: - Following Talk mode

    private var ownsTalk: Bool {
        guard talk.isActive, let current else { return false }
        return talk.conversationID == ObjectIdentifier(current.conversation)
    }

    private func observeTalk(_ connection: Int) {
        guard self.connection == connection else { return }
        withObservationTracking {
            _ = talk.isActive
            _ = talk.state
            _ = talk.isMuted
            _ = talk.isPausedForAttention
            _ = talk.conversationID
            _ = talk.notice
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.connection == connection else { return }
                self.render()
                self.observeTalk(connection)
            }
        }
    }

    private func render() {
        guard let interface else { return }
        let owns = ownsTalk
        let state: CarPlayVoiceState = if !owns {
            .ended
        } else if talk.isPausedForAttention || talk.state == .muted {
            .paused
        } else {
            switch talk.state {
            case .listening: .listening
            case .thinking: .thinking
            case .speaking: .speaking
            case .muted: .paused
            }
        }
        if state != shownState {
            shownState = state
            interface.show(state)
        }
        let offersResume = owns && talk.isMuted && (state == .thinking || state == .speaking)
        if offersResume != resumeOffered {
            resumeOffered = offersResume
            interface.offerResume(offersResume)
        }
        if owns, talk.isPausedForAttention {
            if alert == nil, !attentionDismissed {
                alert = .attention
                interface.present(.alert(Self.attentionNotice))
            }
        } else {
            attentionDismissed = false
            if alert == .attention {
                alert = nil
                interface.dismissPresented()
            }
        }
        // Why the reply plays on the device voice; it waits for any other alert to be dismissed first.
        if owns, let notice = talk.notice, notice.id != shownNoticeID, alert == nil {
            shownNoticeID = notice.id
            alert = .notice
            interface.present(.alert(notice.text))
        }
        if talkWasOwn, !owns, !talk.isActive, let message = talk.endReason?.errorMessage, alert == nil {
            alert = .notice
            interface.present(.alert(message))
        }
        talkWasOwn = owns
    }
}

/// The signed-in server's chats for CarPlay: a new chat starts its session on the first spoken turn, as the composer's
/// does, Chats lists the session list's rows in the server's order, and a row opens through the list's access check.
@MainActor
public final class CarPlayServerChats: CarPlayChatSource {
    private let signedInServer: @MainActor () -> URL?
    private let makeList: @MainActor (URL) -> SessionListViewModel
    private let makeChat: @MainActor (SessionSummary, URL, SessionListViewModel) -> ChatViewModel
    private let defaults: UserDefaults
    private var list: (server: URL, viewModel: SessionListViewModel)?

    public init(
        signedInServer: @escaping @MainActor () -> URL?,
        makeList: @escaping @MainActor (URL) -> SessionListViewModel,
        makeChat: @escaping @MainActor (SessionSummary, URL, SessionListViewModel) -> ChatViewModel,
        defaults: UserDefaults = .standard
    ) {
        self.signedInServer = signedInServer
        self.makeList = makeList
        self.makeChat = makeChat
        self.defaults = defaults
    }

    private func sessionList() -> (server: URL, viewModel: SessionListViewModel)? {
        guard let server = signedInServer() else {
            list = nil
            return nil
        }
        if list?.server != server { list = (server, makeList(server)) }
        return list
    }

    public func newChat() -> CarPlayTalkChat? {
        guard let (server, list) = sessionList() else { return nil }
        let chat = makeChat(SessionSummary(title: String(localized: "New Chat")), server, list)
        // One creation identity across the turn's retries; the server returns the chat it already made.
        let requestID = UUID().uuidString
        chat.talkWaitForSession = { [weak chat] in
            guard let chat else { return false }
            if chat.hasSession { return true }
            guard case .started(let session, let detail) = await list.createSessionResult(requestID: requestID) else {
                return false
            }
            chat.adoptCreatedSession(session, detail: detail)
            return true
        }
        return talkChat(chat)
    }

    /// Opens a row as a tap in the list does: a row the server marks `access_provisional` (CLI, Claude Code, messaging)
    /// stays locked until the chat's first load applies its detail, so Talk mode starts only after that load.
    public func chat(id: String) async -> CarPlayTalkChat? {
        guard let (server, list) = sessionList(),
              let row = list.sessions.first(where: { $0.sessionId == id }),
              let session = await list.sessionToOpen(for: row) else { return nil }
        let chat = makeChat(session, server, list)
        await chat.loadInitialMessages()
        guard !chat.isVerifyingSessionAccess else { return nil }
        return talkChat(chat)
    }

    public func chats() async throws -> [CarPlayChatRow] {
        guard let (_, list) = sessionList() else { throw URLError(.userAuthenticationRequired) }
        guard await list.load(waitForResult: true) else { throw URLError(.cannotLoadFromNetwork) }
        return list.visibleSessions(searchText: "", selectedProjectID: nil).compactMap { session in
            session.sessionId.map { CarPlayChatRow(id: $0, title: SessionRowPresentation.displayTitle(for: session)) }
        }
    }

    /// Talk mode captures through the chat's own controller, with the Speech settings' provider, as in the chat.
    private func talkChat(_ chat: ChatViewModel) -> CarPlayTalkChat {
        let capture = chat.talkVoiceInput
        capture.apiClient = chat.client
        capture.providerPreference = defaults.string(forKey: ComposerSTTProviderPreference.storageKey)
            .flatMap(ComposerSTTProviderPreference.init(rawValue:)) ?? .defaultValue
        return CarPlayTalkChat(conversation: chat, recognizer: capture)
    }
}
