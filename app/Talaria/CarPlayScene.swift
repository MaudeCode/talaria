import CarPlay
import TalariaKit
import UIKit

/// Talaria on the car's screen (TAL-2269): opening it starts Talk mode in a new chat. `CarPlayTalkCoordinator` decides
/// what shows; this scene only turns its templates into CarPlay's.
final class CarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
    private let coordinator = CarPlayTalkCoordinator(talk: .shared, source: CarPlayServerChats())
    private var interface: CarPlayTemplateInterface?

    func templateApplicationScene(
        _ templateApplicationScene: CPTemplateApplicationScene,
        didConnect interfaceController: CPInterfaceController
    ) {
        let interface = CarPlayTemplateInterface(controller: interfaceController)
        self.interface = interface
        coordinator.connect(interface)
    }

    func templateApplicationScene(
        _ templateApplicationScene: CPTemplateApplicationScene,
        didDisconnectInterfaceController interfaceController: CPInterfaceController
    ) {
        coordinator.disconnect()
        interface = nil
    }
}

/// `CPInterfaceController` behind the coordinator's templates.
@MainActor
private final class CarPlayTemplateInterface: NSObject, CarPlayInterfaceControlling, CPInterfaceControllerDelegate {
    var onAction: (@MainActor (CarPlayAction) -> Void)?
    private let controller: CPInterfaceController
    private var voiceControl: CPVoiceControlTemplate?
    /// A state shown before the root finished appearing; CarPlay activates states only on a presented template.
    private var pendingState: CarPlayVoiceState?

    init(controller: CPInterfaceController) {
        self.controller = controller
        super.init()
        controller.delegate = self
    }

    var depth: Int { controller.templates.count }

    func setRoot(_ template: CarPlayTemplate) {
        controller.setRootTemplate(make(template), animated: false) { [weak self] _, _ in
            guard let self, let state = pendingState else { return }
            pendingState = nil
            voiceControl?.activateVoiceControlState(withIdentifier: state.rawValue)
        }
    }

    func push(_ template: CarPlayTemplate) {
        controller.pushTemplate(make(template), animated: true, completion: nil)
    }

    func popToRoot() {
        controller.popToRootTemplate(animated: true, completion: nil)
    }

    /// One alert at a time: a newer one replaces the one showing.
    func present(_ template: CarPlayTemplate) {
        let presented = make(template)
        guard controller.presentedTemplate != nil else {
            return controller.presentTemplate(presented, animated: true, completion: nil)
        }
        controller.dismissTemplate(animated: false) { [weak self] _, _ in
            self?.controller.presentTemplate(presented, animated: true, completion: nil)
        }
    }

    func dismissPresented() {
        guard controller.presentedTemplate != nil else { return }
        controller.dismissTemplate(animated: true, completion: nil)
    }

    func show(_ state: CarPlayVoiceState) {
        guard let voiceControl, controller.templates.contains(voiceControl) else { return pendingState = state }
        voiceControl.activateVoiceControlState(withIdentifier: state.rawValue)
    }

    nonisolated func templateDidAppear(_ aTemplate: CPTemplate, animated: Bool) {
        MainActor.assumeIsolated {
            if aTemplate === voiceControl { onAction?(.voiceControlShown) }
        }
    }

    // MARK: - Templates

    private func make(_ template: CarPlayTemplate) -> CPTemplate {
        switch template {
        case .voiceControl:
            let voiceControl = CPVoiceControlTemplate(voiceControlStates: CarPlayVoiceState.allCases.map(voiceState))
            // The SDK declares the bar buttons only for an iOS 26.4 deployment target; the template has them from 26.4,
            // which the voice-based conversational category needs anyway.
            if let bar = voiceControl as AnyObject as? CPBarButtonProviding {
                bar.leadingNavigationBarButtons = [CPBarButton(title: CarPlayAction.openChats.title) { [weak self] _ in
                    self?.onAction?(.openChats)
                }]
            }
            self.voiceControl = voiceControl
            return voiceControl
        case .chats(let rows):
            let items = rows.prefix(CPListTemplate.maximumItemCount).map { row in
                let item = CPListItem(text: row.title, detailText: nil)
                item.handler = { [weak self] _, completion in
                    self?.onAction?(.selectChat(row.id))
                    completion()
                }
                return item
            }
            return CPListTemplate(title: CarPlayAction.openChats.title, sections: [CPListSection(items: Array(items))])
        case .alert(let text):
            let dismiss = CPAlertAction(title: CarPlayAction.dismissAlert.title, style: .cancel) { [weak self] _ in
                self?.onAction?(.dismissAlert)
            }
            return CPAlertTemplate(titleVariants: [text], actions: [dismiss])
        }
    }

    private func voiceState(_ state: CarPlayVoiceState) -> CPVoiceControlState {
        let voiceState = CPVoiceControlState(identifier: state.rawValue, titleVariants: [state.title],
                                             image: UIImage(systemName: state.symbolName), repeats: false)
        if #available(iOS 26.4, *) {
            voiceState.actionButtons = state.actions.map { action in
                let button = CPButton(image: UIImage(systemName: action.symbolName) ?? UIImage()) { [weak self] _ in
                    self?.onAction?(action)
                }
                button.title = action.title
                return button
            }
        }
        return voiceState
    }
}

private extension CarPlayVoiceState {
    var symbolName: String {
        switch self {
        case .listening: "waveform"
        case .thinking: "ellipsis"
        case .speaking: "speaker.wave.2.fill"
        case .paused: "pause.fill"
        case .ended: "mic.slash"
        }
    }
}

private extension CarPlayAction {
    var symbolName: String {
        switch self {
        case .mute: "mic.slash.fill"
        case .resume: "mic.fill"
        case .end: "xmark"
        default: "waveform"
        }
    }
}

/// The signed-in server's chats for CarPlay: new chats start their session on the first spoken turn, as the
/// composer's do, and Chats lists the session list's rows in the server's order.
@MainActor
final class CarPlayServerChats: CarPlayChatSource {
    /// The signed-in server; `TalariaApp` sets it at launch.
    static var signedInServer: @MainActor () -> URL? = { nil }

    private var list: (server: URL, viewModel: SessionListViewModel)?

    private func sessionList() -> (server: URL, viewModel: SessionListViewModel)? {
        guard let server = Self.signedInServer() else {
            list = nil
            return nil
        }
        if list?.server != server {
            list = (server, SessionListViewModel(server: server, responseCache: .app(server: server)))
        }
        return list
    }

    func newChat() -> CarPlayTalkChat? {
        guard let (server, list) = sessionList() else { return nil }
        let chat = ChatView.makeViewModel(session: SessionSummary(title: String(localized: "New Chat")), server: server,
                                          sessionListOwner: list)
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

    func chat(id: String) -> CarPlayTalkChat? {
        guard let (server, list) = sessionList(),
              let session = list.sessions.first(where: { $0.sessionId == id }) else { return nil }
        return talkChat(ChatView.makeViewModel(session: session, server: server, sessionListOwner: list))
    }

    func chats() async throws -> [CarPlayChatRow] {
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
        capture.providerPreference = UserDefaults.standard.string(forKey: ComposerSTTProviderPreference.storageKey)
            .flatMap(ComposerSTTProviderPreference.init(rawValue:)) ?? .defaultValue
        return CarPlayTalkChat(conversation: chat, recognizer: capture)
    }
}
