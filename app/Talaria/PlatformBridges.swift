import TalariaKit
import UIKit

/// Connects TalariaKit's platform hooks to the App's UIKit, ActivityKit and App Intents implementations. TalariaKit
/// builds and tests on macOS, so it never calls those frameworks itself. `TalariaApp.init` runs this before anything
/// else, so every hook is in place before the first view model, session or activity exists.
enum PlatformBridges {
    @MainActor
    static func install() {
        #if DEBUG
        UITestURLSessionHook.configure = UITestFixtureURLProtocol.configure
        #endif
        HapticEmitter.perform = UIKitHaptics.perform
        HapticButtonHaptics.perform = UIKitHaptics.perform
        PlatformHooks.refreshProfileShortcuts = { ProfileEntityProvider.refreshAppShortcuts(changed: $0) }
        PlatformHooks.liveActivityManager = { AgentLiveActivityManager.shared }
        PlatformHooks.copyText = { UIPasteboard.general.string = $0 }
        PlatformHooks.isApplicationActive = { UIApplication.shared.applicationState == .active }
        PlatformHooks.holdScreenForDictation = DictationScreenHold.hold
        PlatformHooks.holdScreenForTalkMode = DictationScreenHold.keepAwake
        PlatformHooks.authenticateInBrowser = { url, scheme in
            try await OIDCWebAuthenticationPresenter.shared.authenticate(url: url, callbackScheme: scheme)
        }
        _ = AppLockCoverPresenter.shared
        _ = WindowActivity.shared
    }
}

/// TAL-970: while dictation records, the screen stays awake and, on iPhone, the window it started in keeps its
/// orientation. `TalariaAppDelegate` answers UIKit's orientation question through `supportedOrientations(for:)`.
/// Talk mode keeps the screen awake through `keepAwake` alone (TAL-1474).
@MainActor
enum DictationScreenHold {
    private static var lockedScene: (id: String, orientations: UIInterfaceOrientationMask)?
    private static var idleTimerWasDisabled = false
    private static var awakeHolds = 0

    /// Each holder balances its `true` with one `false`; the idle timer returns to its own setting after the last.
    static func keepAwake(_ held: Bool) {
        let application = UIApplication.shared
        if held {
            if awakeHolds == 0 { idleTimerWasDisabled = application.isIdleTimerDisabled }
            awakeHolds += 1
            application.isIdleTimerDisabled = true
        } else if awakeHolds > 0 {
            awakeHolds -= 1
            if awakeHolds == 0 { application.isIdleTimerDisabled = idleTimerWasDisabled }
        }
    }

    static func hold(_ held: Bool) {
        keepAwake(held)
        if held {
            // The window dictation started in is the key one when several are open side by side.
            let active = windowScenes.filter { $0.activationState == .foregroundActive }
            guard UIDevice.current.userInterfaceIdiom == .phone,
                  let scene = active.first(where: { $0.keyWindow != nil }) ?? active.first,
                  let orientations = orientations(locking: scene.interfaceOrientation)
            else { return }
            lockedScene = (scene.session.persistentIdentifier, orientations)
            updateOrientations(of: scene)
        } else {
            guard let locked = lockedScene else { return }
            lockedScene = nil
            windowScenes.filter { $0.session.persistentIdentifier == locked.id }.forEach(updateOrientations)
        }
    }

    static func supportedOrientations(for window: UIWindow?) -> UIInterfaceOrientationMask {
        if let lockedScene, window?.windowScene?.session.persistentIdentifier == lockedScene.id {
            return lockedScene.orientations
        }
        // Info.plist's lists, which the delegate's answer replaces.
        return UIDevice.current.userInterfaceIdiom == .pad ? .all : .allButUpsideDown
    }

    private static var windowScenes: [UIWindowScene] {
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    }

    private static func orientations(locking orientation: UIInterfaceOrientation) -> UIInterfaceOrientationMask? {
        switch orientation {
        case .portrait: .portrait
        case .portraitUpsideDown: .portraitUpsideDown
        case .landscapeLeft: .landscapeLeft
        case .landscapeRight: .landscapeRight
        case .unknown: nil
        @unknown default: nil
        }
    }

    private static func updateOrientations(of scene: UIWindowScene) {
        for window in scene.windows {
            window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
        }
    }
}

/// TAL-2388: tells the event router which window was active last, and brings a window forward when it asks.
@MainActor
private final class WindowActivity {
    static let shared = WindowActivity(router: .shared)
    private var observers: [NSObjectProtocol] = []

    init(router: AppIntentRouter) {
        router.bringForward = { window in
            guard let session = UIApplication.shared.openSessions.first(where: { $0.persistentIdentifier == window })
            else { return }
            UIApplication.shared.activateSceneSession(for: UISceneSessionActivationRequest(session: session))
        }
        let center = NotificationCenter.default
        // A window becoming key is the user moving to it, though both windows stay active side by side.
        observers = [
            center.addObserver(forName: UIScene.didActivateNotification, object: nil, queue: nil) { notification in
                let scene = notification.object as? UIWindowScene
                MainActor.assumeIsolated { scene?.windowSceneID.map(router.windowDidBecomeActive) }
            },
            center.addObserver(forName: UIWindow.didBecomeKeyNotification, object: nil, queue: nil) { notification in
                let window = notification.object as? UIWindow
                MainActor.assumeIsolated { window?.windowScene?.windowSceneID.map(router.windowDidBecomeActive) }
            },
            center.addObserver(forName: UIScene.didDisconnectNotification, object: nil, queue: nil) { notification in
                let scene = notification.object as? UIWindowScene
                MainActor.assumeIsolated { scene?.windowSceneID.map(router.windowDidClose) }
            }
        ]
    }
}

/// TAL-2389: opens a chat or section in a new window beside the window that asked.
struct WindowOpener {
    let open: @MainActor (_ target: OpenWindowTarget, _ title: String, _ from: String?) -> Void

    @MainActor static var system: Self? {
        guard UIApplication.shared.supportsMultipleScenes else { return nil }
        return Self { target, title, window in
            var request = UISceneSessionActivationRequest(userActivity: target.activity(title: title))
            let options = UIScene.ActivationRequestOptions()
            options.requestingScene = UIApplication.shared.connectedScenes.first { $0.windowSceneID == window }
            request.options = options
            UIApplication.shared.activateSceneSession(for: request)
        }
    }
}

extension UIScene {
    /// The identity a Talaria window goes by in the event router and the visible-chat registry (TAL-2388).
    var windowSceneID: String? {
        session.role == .windowApplication ? session.persistentIdentifier : nil
    }
}
