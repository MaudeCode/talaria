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
    /// The chat a Chats row continues.
    func chat(id: String) -> CarPlayTalkChat?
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
    private var chatsLoad: Task<Void, Never>?
    /// Chats muted Talk mode, so the voice control screen unmutes it when it returns.
    private var mutedForChats = false
    private var shownState: CarPlayVoiceState?
    private var alert: AlertReason?
    /// The driver dismissed this pause's alert; the next pause shows it again.
    private var attentionDismissed = false
    private var talkWasOwn = false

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
        chatsLoad?.cancel()
        chatsLoad = nil
        if ownsTalk { talk.end(.ended) }
        current = nil
        mutedForChats = false
        shownState = nil
        alert = nil
        attentionDismissed = false
        talkWasOwn = false
    }

    // MARK: - Actions

    private func perform(_ action: CarPlayAction) {
        switch action {
        case .mute:
            if ownsTalk, talk.state != .muted { talk.toggleMute() }
        case .resume:
            if ownsTalk, talk.state == .muted { talk.toggleMute() }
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
            if ownsTalk, talk.state == .muted { talk.toggleMute() }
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
        guard let chat = source.chat(id: id) else {
            return presentNotice(String(localized: "Couldn't open that chat."))
        }
        mutedForChats = false
        interface?.popToRoot()
        start(chat)
    }

    private func start(_ chat: CarPlayTalkChat) {
        current = chat
        talk.start(in: chat.conversation, recognizer: chat.recognizer, attentionNotice: Self.attentionNotice)
        render()
    }

    /// Loads the server's chats, then shows them; recording stops while the list is on screen.
    private func openChats() {
        // Chats opens from the root only, so the list sits at depth 2.
        guard let interface, interface.depth == 1, chatsLoad == nil else { return }
        let connection = connection
        let source = source
        chatsLoad = Task { [weak self] in
            let rows = try? await source.chats()
            guard let self, self.connection == connection, !Task.isCancelled else { return }
            self.chatsLoad = nil
            guard let rows else { return self.presentNotice(String(localized: "Couldn't load your chats.")) }
            guard let interface = self.interface, interface.depth == 1 else { return }
            if self.ownsTalk, self.talk.state != .muted, !self.talk.isPausedForAttention {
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
            _ = talk.isPausedForAttention
            _ = talk.conversationID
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
        if talkWasOwn, !owns, !talk.isActive, let message = talk.endReason?.errorMessage, alert == nil {
            alert = .notice
            interface.present(.alert(message))
        }
        talkWasOwn = owns
    }
}
