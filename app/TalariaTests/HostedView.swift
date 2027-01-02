import Darwin
import SwiftUI
import UIKit
import XCTest
@testable import Talaria
import TalariaKit

/// Set by `TALARIA_TEST_SCREENSHOTS=1 scripts/test-ios`, as a marker in the run's directory.
let keepsHostedScreenshots = FileManager.default.fileExists(
    atPath: URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent(".codex-tmp/xctest/test-screenshots").path
)

/// Window sizes hosted presentation tests lay a screen out in (TAL-856).
enum HostedSize {
    static let phone = CGSize(width: 390, height: 844)
    static let phoneLandscape = CGSize(width: 844, height: 390)
    static let padLandscape = CGSize(width: 1194, height: 834)
    /// The iPhone Duo's displays, measured on its simulator (TAL-1453). The inner display is regular in both
    /// dimensions, so it takes the split view.
    static let duoOuter = CGSize(width: 466, height: 678)
    static let duoOuterLandscape = CGSize(width: 678, height: 466)
    static let duoInner = CGSize(width: 669, height: 951)
    static let duoInnerLandscape = CGSize(width: 951, height: 669)
    /// A sheet's safe area on the Duo outer screen, measured on the phone: its status column at the right edge
    /// narrows every row (TAL-2173 phone check).
    static let duoOuterSheetInsets = UIEdgeInsets(top: 8, left: 0, bottom: 35, right: 77)
}

/// Shared page matrix, including the four layouts used by What's New.
struct HostedVariant {
    let name: String
    let size: CGSize
    let style: UIUserInterfaceStyle
    let textSize: UIContentSizeCategory
    var safeAreaInsets: UIEdgeInsets? = nil

    static let gallery: [Self] = [
        .init(name: "phone-light", size: HostedSize.phone, style: .light, textSize: .large),
        .init(name: "phone-dark", size: HostedSize.phone, style: .dark, textSize: .large),
        .init(name: "phone-ax5", size: HostedSize.phone, style: .light, textSize: .accessibilityExtraExtraExtraLarge),
        .init(name: "duo-outer", size: HostedSize.duoOuter, style: .dark, textSize: .large),
        .init(name: "duo-inner", size: HostedSize.duoInner, style: .light, textSize: .large),
    ]

    /// Every one of `variants` in a screenshot run; otherwise only the named ones, for a test whose assertions do not
    /// depend on the rest.
    static func rendered(_ variants: [Self] = gallery, otherwise names: Set<String>) -> [Self] {
        // A misspelt name would otherwise leave the caller's loop empty, and the test would pass having rendered nothing.
        precondition(names.isSubset(of: variants.map(\.name)), "Unknown variant names: \(names.subtracting(variants.map(\.name)))")
        return keepsHostedScreenshots ? variants : variants.filter { names.contains($0.name) }
    }
}

/// The test host's scene, which hosted windows share. The host shows whichever display the device is on: an iPhone
/// Duo simulator under `xcodebuild test` boots closed, onto its compact cover. A hosted window lays out the display it
/// is sized for instead, whatever the device's posture (TAL-1547).
@MainActor
enum HostedScene {
    /// Tracks whether the host lost the foreground, and whether a running test already reported that failure.
    enum ForegroundLoss: Equatable {
        case none
        case outsideTest
        case reportedByTest
    }

    /// Set once the host's scene could not be brought back to the foreground. A failure outside any test (bundle or
    /// class warm-up) bails out remaining warm-up calls without waiting again, while the first hosted test still fails
    /// by name with the scene states; every later hosted test then skips at once (TAL-2347, TAL-3659).
    static var foregroundLoss: ForegroundLoss = .none

    /// Identity of the test case XCTest is currently running, maintained by `HostedTestBundle` via `XCTestObservation`.
    static var activeTestCaseID: ObjectIdentifier?

    /// The host's scene once it is in the foreground; a test can start before the scene connects. A simulator
    /// SpringBoard that restarts mid-run leaves the host running in the background, where no hosted window draws, and
    /// nothing else brings it back, so a backgrounded host is opened again (TAL-2347).
    static func current(
        connectedScenes: @MainActor () -> [UIScene] = { Array(UIApplication.shared.connectedScenes) },
        reopen: @MainActor () -> Bool = { reopenHost() },
        timeout: TimeInterval = 10,
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws -> UIWindowScene {
        func scene() -> UIWindowScene? {
            connectedScenes().lazy.compactMap { $0 as? UIWindowScene }
                .first { $0.activationState == .foregroundActive }
        }
        if let scene = scene() {
            foregroundLoss = .none
            return scene
        }
        let inTest = activeTestCaseID != nil
        switch foregroundLoss {
        case .reportedByTest:
            throw XCTSkip("An earlier hosted test failed because the test host left the foreground")
        case .outsideTest where !inTest:
            throw XCTSkip("The test host left the foreground during warm-up")
        case .none, .outsideTest:
            break
        }
        var reopened = false
        let deadline = Date().addingTimeInterval(timeout)
        while scene() == nil, Date() < deadline {
            // A host leaving for another app passes through inactive first, so watch for the background throughout.
            if !reopened, connectedScenes().contains(where: { $0.activationState == .background }) {
                reopened = true
                print("The test host's scene was in the background; reopened: \(reopen())")
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        }
        let found = scene()
        if found != nil {
            foregroundLoss = .none
        } else {
            foregroundLoss = inTest ? .reportedByTest : .outsideTest
        }
        let states = connectedScenes().map { "\($0.activationState.rawValue)" }
        if !inTest, found == nil {
            throw XCTSkip("The test host's scene never reached the foreground; scene states \(states)")
        }
        return try XCTUnwrap(found, "The test host's scene never reached the foreground; scene states \(states)",
                             file: file, line: line)
    }

    /// Brings the host back to the foreground, as tapping its icon does. UIKit gives an iPhone app no public way to
    /// foreground itself: `activateSceneSession` refuses on a device without multiple scenes.
    private static func reopenHost() -> Bool {
        let selector = NSSelectorFromString("openApplicationWithBundleID:")
        guard let bundleID = Bundle.main.bundleIdentifier,
              let workspace = (NSClassFromString("LSApplicationWorkspace") as AnyObject?)?
                .perform(NSSelectorFromString("defaultWorkspace"))?.takeUnretainedValue(),
              let method = class_getInstanceMethod(object_getClass(workspace), selector) else { return false }
        typealias Open = @convention(c) (AnyObject, Selector, NSString) -> Bool
        return unsafeBitCast(method_getImplementation(method), to: Open.self)(workspace, selector, bundleID as NSString)
    }

    /// A window in the host's scene, `size` points or the display's own size. A window sized for another display takes
    /// none of this display's vertical bar: a closed Duo's cover places one, which an inner-display or phone window
    /// would otherwise inherit and lay its bars out against.
    static func window(size: CGSize? = nil, file: StaticString = #filePath, line: UInt = #line) throws -> UIWindow {
        _ = silencesHinge
        _ = usesLocalKeyboard
        let scene = try current(file: file, line: line)
        let window = UIWindow(windowScene: scene)
        // A pooled simulator can be left in dark mode, so a test that wants dark asks for it (TAL-3656).
        window.traitOverrides.userInterfaceStyle = .light
        windows.add(window)
        guard let size, size != scene.coordinateSpace.bounds.size else { return window }
        window.frame = CGRect(origin: .zero, size: size)
        suppressVerticalBar(in: window)
        return window
    }

    /// Hosted windows not yet taken down by a fixture's teardown.
    private static let windows = NSHashTable<UIWindow>.weakObjects()

    /// Takes down every hosted window, so no screen is left to start work against a fixture that is ending (TAL-1097).
    static func dismantleWindows() {
        windows.allObjects.forEach(dismantle)
        windows.removeAllObjects()
    }

    static func dismantle(_ window: UIWindow) {
        window.isHidden = true
        window.rootViewController = nil
    }

    /// Lets interactions created while it is set read the device's hinge, for a test of the hinge's own delivery.
    static var deliversHinge = false

    /// The hinge interactions created with the ignoring handler, so a test can check a screen's own reader is one.
    /// The swizzled initializer runs on the main thread, as UIKit creates interactions there.
    nonisolated(unsafe) static let silencedHingeInteractions = NSHashTable<AnyObject>.weakObjects()

    /// Hosted screens see no hinge, as on a phone: a closed Duo's hinge, delivered after the screen's first layout,
    /// re-admits a regular-width split and drops a Sidebar press queued meanwhile. The App reads the hinge through
    /// `UIHingeInteraction`, so every interaction's handler is replaced with one that ignores updates unless
    /// `deliversHinge` is set when it is created.
    private static let silencesHinge: Void = {
        guard #available(iOS 27.1, *) else { return }
        let selector = NSSelectorFromString("initWithUpdateHandler:")
        guard let method = class_getInstanceMethod(UIHingeInteraction.self, selector) else { return }
        typealias Initialize = @convention(c) (AnyObject, Selector, AnyObject) -> AnyObject
        let initialize = unsafeBitCast(method_getImplementation(method), to: Initialize.self)
        let ignoresUpdates: @convention(block) (AnyObject, AnyObject) -> Void = { _, _ in }
        let replacement: @convention(block) (AnyObject, AnyObject) -> AnyObject = { interaction, handler in
            let delivers = MainActor.assumeIsolated { deliversHinge }
            let initialized = initialize(interaction, selector, delivers ? handler : ignoresUpdates as AnyObject)
            if !delivers { silencedHingeInteractions.add(initialized) }
            return initialized
        }
        method_setImplementation(method, imp_implementationWithBlock(replacement))
    }()

    /// Lets hosted text views connect to the simulator's remote software keyboard service when a test explicitly
    /// checks keyboard presentation or geometry (such as `ComposerDropHostedTests`).
    static var usesSystemKeyboard = false

    nonisolated(unsafe) private static var localInputViewKey: UInt8 = 0

    /// Hosted text views and text fields default to a per-instance zero-frame local `inputView` unless
    /// `usesSystemKeyboard` is set (TAL-3073). Ordinary typing, search, and send tests keep full first-responder and
    /// text-input semantics without waking `_UIRemoteKeyboards` XPC, `UIKBDynamicRenderFactory`, or
    /// `UIKBFeedbackGenerator` on loaded runners.
    private static let usesLocalKeyboard: Void = {
        let selector = #selector(getter: UIResponder.inputView)
        typealias Getter = @convention(c) (AnyObject, Selector) -> UIView?
        for targetClass in [UITextView.self, UITextField.self] as [AnyClass] {
            guard let method = class_getInstanceMethod(targetClass, selector) else { continue }
            let original = unsafeBitCast(method_getImplementation(method), to: Getter.self)
            let replacement: @convention(block) (AnyObject) -> UIView? = { input in
                if let explicit = original(input, selector) { return explicit }
                guard !MainActor.assumeIsolated({ usesSystemKeyboard }) else { return nil }
                if let local = objc_getAssociatedObject(input, &localInputViewKey) as? UIView {
                    return local
                }
                let local = MainActor.assumeIsolated { UIView(frame: .zero) }
                objc_setAssociatedObject(input, &localInputViewKey, local, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
                return local
            }
            let implementation = imp_implementationWithBlock(replacement)
            if !class_addMethod(targetClass, selector, implementation, method_getTypeEncoding(method)) {
                method_setImplementation(method, implementation)
            }
        }
    }()

    /// UIKit derives the public `verticalBarEdge` from private traits and offers no public override; this sets the
    /// one that suppresses the bar, through the window's trait overrides.
    private static func suppressVerticalBar(in window: UIWindow) {
        guard let trait = NSClassFromString("_UITraitVerticalBarSuppressed") else { return }
        let overrides = window.value(forKey: "traitOverrides") as AnyObject
        let selector = NSSelectorFromString("setNSIntegerValue:forTrait:")
        guard let method = class_getInstanceMethod(object_getClass(overrides), selector) else { return }
        typealias SetValue = @convention(c) (AnyObject, Selector, Int, AnyClass) -> Void
        unsafeBitCast(method_getImplementation(method), to: SetValue.self)(overrides, selector, 1, trait)
    }
}

/// Reads the public UIKit items SwiftUI emits, including grouped and bottom-bar actions.
extension HostedAccessibility {
    /// The page supplying the visible title menu, beyond sidebar and inspector navigation wrappers. With `filled: false`
    /// it is the page that registers one, whatever the menu holds: SwiftUI can commit a replaced root's content a frame
    /// before it fills that root's title and title menu (TAL-1978).
    static func titleMenuController(in window: UIWindow, filled: Bool = true) -> UIViewController? {
        func find(_ controller: UIViewController) -> UIViewController? {
            if let navigation = controller as? UINavigationController, let top = navigation.topViewController {
                return find(top)
            }
            if let provider = controller.navigationItem.titleMenuProvider,
               !filled || provider([])?.children.isEmpty == false { return controller }
            for child in controller.children {
                if let page = find(child) { return page }
            }
            return nil
        }
        return window.rootViewController.flatMap(find)
    }

    static func menuActions(in menu: UIMenu) -> [UIAction] {
        menu.children.flatMap { element -> [UIAction] in
            // SwiftUI represents the informational full title as a disabled, imageless item.
            if let action = element as? UIAction {
                return action.image == nil && action.attributes.contains(.disabled) ? [] : [action]
            }
            if let nested = element as? UIMenu { return menuActions(in: nested) }
            return []
        }
    }

    static func toolbarItems(in window: UIWindow) -> [UIBarButtonItem] {
        window.rootViewController.map(toolbarItems(under:)) ?? []
    }

    /// The items one controller and its children show, such as one column of a split view.
    static func toolbarItems(under root: UIViewController) -> [UIBarButtonItem] {
        var result: [UIBarButtonItem] = []
        var visited: Set<ObjectIdentifier> = []
        func visit(_ controller: UIViewController) {
            guard visited.insert(ObjectIdentifier(controller)).inserted,
                  let view = controller.viewIfLoaded, view.window != nil,
                  !view.isHidden, !view.accessibilityElementsHidden else { return }
            let navigation = controller as? UINavigationController
            let navigationItems = [controller.navigationItem] + [navigation?.navigationBar.topItem].compactMap { $0 }
            result += controller.toolbarItems ?? []
            for item in navigationItems {
                result += (item.leftBarButtonItems ?? []) + (item.rightBarButtonItems ?? [])
                result += (item.leadingItemGroups + item.trailingItemGroups).flatMap(\.barButtonItems)
            }
            if let navigation, let visible = navigation.visibleViewController {
                visit(visible)
            } else {
                controller.children.forEach(visit)
            }
            if let presented = controller.presentedViewController { visit(presented) }
        }
        visit(root)
        var seen: Set<ObjectIdentifier> = []
        return result.filter { seen.insert(ObjectIdentifier($0)).inserted }
    }

    /// The regular-width split view; the chat's inspector is a split view controller of its own.
    static func splitViewController(under controller: UIViewController?) -> UISplitViewController? {
        guard let controller else { return nil }
        var candidates: [UISplitViewController] = []
        func collect(_ current: UIViewController) {
            if let split = current as? UISplitViewController { candidates.append(split) }
            current.children.forEach(collect)
        }
        collect(controller)
        // The detail-level inspector also uses UISplitViewController, with its own default 320pt primary.
        // Identify the app split by its sidebar, preferring it over an inspector that wraps the app split.
        if let appSplit = candidates.reversed().first(where: { split in
            guard let primary = split.viewController(for: .primary), primary.isViewLoaded else { return false }
            return primary.view.firstView(ofType: UICollectionView.self, where: { $0.accessibilityIdentifier == "app-sidebar" }) != nil
        }) { return appSplit }
        return candidates.first { !NSStringFromClass(type(of: $0)).contains("Inspector") }
    }

    /// The navigation controller whose visible page shows `item`, as `toolbarItems(in:)` gathers them.
    static func navigationController(showing item: UIBarButtonItem, in window: UIWindow) -> UINavigationController? {
        navigationController(in: window) { toolbarItems(under: $0).contains(where: { $0 === item }) }
    }

    static func navigationController(
        in window: UIWindow, where matches: @escaping (UINavigationController) -> Bool
    ) -> UINavigationController? {
        func find(_ controller: UIViewController) -> UINavigationController? {
            if let navigation = controller as? UINavigationController, matches(navigation) {
                return navigation.children.lazy.compactMap(find).first ?? navigation
            }
            return controller.children.lazy.compactMap(find).first
        }
        return window.rootViewController.flatMap(find)
    }

    static func toolbarItem(_ title: String, in window: UIWindow) -> UIBarButtonItem? {
        toolbarItems(in: window).first { $0.title == title || $0.accessibilityLabel == title || $0.primaryAction?.title == title }
    }

    /// The system may move an action into its overflow menu instead of mounting a visible bar control.
    static func toolbarAction(_ title: String, in window: UIWindow) -> NSObject? {
        if let item = toolbarItem(title, in: window) { return item }
        func action(in menu: UIMenu) -> UIAction? {
            for child in menu.children {
                if let action = child as? UIAction, action.title == title { return action }
                if let nested = child as? UIMenu, let found = action(in: nested) { return found }
            }
            return nil
        }
        return toolbarItems(in: window).compactMap(\.menu).lazy.compactMap { action(in: $0) }.first
    }
}

extension XCTestCase {
    /// Renders a fresh page per variant and releases it before mounting the next one.
    @MainActor
    func renderHostedPage<Content: View>(
        _ name: String,
        variants: [HostedVariant] = HostedVariant.gallery,
        @ViewBuilder content: () throws -> Content,
        prepare: (UIWindow) async throws -> Void = { _ in },
        inspect: (UIWindow, HostedVariant) async throws -> Void
    ) async throws {
        for variant in variants {
            let window = try hostWindow(try content(), size: variant.size) {
                $0.userInterfaceStyle = variant.style
                $0.preferredContentSizeCategory = variant.textSize
            }
            if let insets = variant.safeAreaInsets {
                applySafeArea(insets, to: window, "\(name)-\(variant.name)")
            }
            defer {
                attachFailureScreenshot(window, name: "\(name)-\(variant.name) failure")
                window.isHidden = true
                window.rootViewController = nil
            }
            try await prepare(window)
            try await inspect(window, variant)
            attachHostedScreenshot(window, name: "\(name)-\(variant.name)")
        }
    }

    /// Makes `insets` the whole safe area of `window`'s root: the host simulator's own insets differ from the display
    /// a hosted window models.
    @MainActor
    func applySafeArea(_ insets: UIEdgeInsets, to window: UIWindow, _ context: String = "",
                       file: StaticString = #filePath, line: UInt = #line) {
        guard let root = window.rootViewController else { return }
        let added = root.additionalSafeAreaInsets
        let host = root.view.safeAreaInsets
        root.additionalSafeAreaInsets = UIEdgeInsets(
            top: insets.top - host.top + added.top, left: insets.left - host.left + added.left,
            bottom: insets.bottom - host.bottom + added.bottom, right: insets.right - host.right + added.right)
        window.layoutIfNeeded()
        settle()
        XCTAssertEqual(root.view.safeAreaInsets, insets, "\(context): the modelled safe area", file: file, line: line)
    }

    /// Finds `match` on a lazily built screen: checks what is on screen, then pages the main list down until the
    /// element appears or the list ends. Cells above and below the viewport do not exist, so a single scan misses them.
    @MainActor
    func requireElementScrolling(
        in window: UIWindow, _ message: String, file: StaticString = #filePath, line: UInt = #line,
        where match: @escaping (NSObject) -> Bool
    ) async throws -> NSObject {
        let root = window.rootViewController
        let view = root?.presentedViewController?.view ?? root?.view
        let scroll = try XCTUnwrap(view?.firstView(ofType: UIScrollView.self) {
            $0.accessibilityIdentifier != "app-sidebar" && $0.bounds.height > 300
        }, "No scrolling list", file: file, line: line)
        for _ in 0..<12 {
            if await awaitCondition(timeout: 1, { HostedAccessibility.elements(in: window).contains(where: match) }),
               let found = HostedAccessibility.elements(in: window).first(where: match) {
                return found
            }
            let bottom = max(0, scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height)
            if scroll.contentOffset.y >= bottom - 1 { break }
            let visibleHeight = max(1, scroll.bounds.height - scroll.adjustedContentInset.top - scroll.adjustedContentInset.bottom)
            scroll.setContentOffset(CGPoint(x: 0, y: min(bottom, scroll.contentOffset.y + visibleHeight * 0.8)), animated: false)
            settle(0.2)
        }
        let labels = HostedAccessibility.labels(in: window).joined(separator: "\n")
        return try XCTUnwrap(HostedAccessibility.elements(in: window).first(where: match), "\(message); on screen:\n\(labels)", file: file, line: line)
    }

    /// SwiftUI toolbar menus defer their actions until UIKit presents them.
    @MainActor
    func hostedMenuActions(
        _ title: String, readyAction: String, in window: UIWindow, inspect: (() async throws -> Void)? = nil
    ) async throws -> [UIAction] {
        var trigger: NSObject?
        var control: UIControl?
        let found = await awaitCondition {
            let element = HostedAccessibility.element(in: window, label: title)
            control = (element as? UIControl) ?? window.firstView(ofType: UIControl.self) { $0.accessibilityLabel == title }
            if control == nil, let element {
                // Composer menu labels are SwiftUI accessibility nodes over a non-accessible UIKit button.
                let frame = window.convert(element.accessibilityFrame, from: window.screen.coordinateSpace)
                control = window.firstView(ofType: UIButton.self) { button in
                    button.menu != nil && button.isEnabled
                        && window.convert(button.bounds, from: button).contains(CGPoint(x: frame.midX, y: frame.midY))
                }
            }
            trigger = control ?? element
            return trigger != nil
        }
        XCTAssertTrue(found, "Missing \(title) menu control")
        XCTAssertTrue(HostedAccessibility.activate(try XCTUnwrap(trigger)))
        var actions: [UIAction] = []
        var visibleInteraction: UIContextMenuInteraction?
        let resolved = await awaitCondition {
            // Toolbar menus have a UIControl; an inline SwiftUI Menu exposes an accessibility node instead.
            var pending: [UIView] = [window]
            var interactions = control?.contextMenuInteraction.map { [$0] } ?? []
            while let view = pending.popLast() {
                interactions += view.interactions.compactMap { $0 as? UIContextMenuInteraction }
                pending += view.subviews
            }
            for interaction in interactions {
                interaction.updateVisibleMenu { menu in
                    let candidate = HostedAccessibility.menuActions(in: menu)
                    if candidate.contains(where: { $0.title == readyAction }) {
                        actions = candidate
                        visibleInteraction = interaction
                    }
                    return menu
                }
            }
            return visibleInteraction != nil
        }
        XCTAssertTrue(resolved, "The visible menu must resolve its real actions")
        let interaction = try XCTUnwrap(visibleInteraction)
        attachHostedScreenshot(window, name: "\(title.lowercased())-menu")
        try await inspect?()
        interaction.dismissMenu()
        let closed = await awaitCondition {
            HostedAccessibility.element(in: window, label: readyAction) == nil
                && window.firstView(ofType: UIView.self, where: { $0.accessibilityLabel == readyAction && !$0.isHidden }) == nil
        }
        XCTAssertTrue(closed, "The menu must dismiss before invoking an action that may present a dialog")
        return actions
    }

    /// Samples every frame `window`'s scene commits, rather than only the settled one, right after UIKit sends it to the
    /// render server. A run-loop observer is no substitute: it runs only when the run loop goes idle, so a busy main
    /// thread commits frames it never sees, and it runs after SwiftUI may have updated its graph past the last commit,
    /// so the accessibility tree and a bar's title menu read there show a frame no commit drew (TAL-2384).
    @MainActor
    func sampleCommittedLayouts(in window: UIWindow, _ sample: @escaping @MainActor () -> Void,
                                during transition: () async throws -> Void) async throws {
        let link = UIUpdateLink(windowScene: try XCTUnwrap(window.windowScene))
        link.addAction(to: .afterCATransactionCommit) { _, _ in sample() }
        link.requiresContinuousUpdates = true
        link.isEnabled = true
        defer { link.isEnabled = false }
        try await transition()
    }

    /// Evidence of what a passing test laid out, for `TALARIA_TEST_SCREENSHOTS=1 scripts/test-ios`. Any other run only
    /// commits the window: rendering every window took over a tenth of a run, while what a test's next step can rely on
    /// is only that commit (`testDeepLinkedChatKeepsNavigationStackAndToolbarMounted`) (TAL-1897).
    @MainActor
    func attachHostedScreenshot(_ window: UIWindow, name: String) {
        // The commit applies offscreen SwiftUI updates. Capture the following frame, so a newly mounted header or
        // composer is not photographed with its previous presentation.
        commitDisplay(of: window)
        guard keepsHostedScreenshots else { return }
        settle()
        attachWindowImage(window, name: name, lifetime: .keepAlways)
    }

    /// Lays `window` out and waits for two display updates of its scene, so the SwiftUI and UIKit work queued before
    /// the call has committed and drawn. A one-pixel drawing of the window forced the same commit, but the simulator's
    /// render server snapshots the whole window for every drawing and, on a hosted runner, kept about 35 MB per
    /// drawing across tests: ChatHostedTests' drawings took it past 3 GB on a 7 GB runner, which then swapped until a
    /// test hung (TAL-2553). Bounded by `waitUntil`'s shared ceiling.
    @MainActor
    func commitDisplay(of window: UIWindow) {
        window.layoutIfNeeded()
        guard let scene = window.windowScene else { return }
        var updates = 0
        let link = UIUpdateLink(windowScene: scene)
        link.addAction(to: .afterUpdateComplete) { _, _ in updates += 1 }
        link.requiresContinuousUpdates = true
        link.isEnabled = true
        defer { link.isEnabled = false }
        waitUntil { updates >= 2 }
    }

    /// Taps an alert's button: SwiftUI alerts are `UIAlertController`s, whose buttons ignore `accessibilityActivate`.
    /// Dismisses the alert before its action runs, since that action may present another one. Returns once the action has
    /// run and the window has committed what it changed. The action can run on a later main-queue turn than the
    /// dismissal, and one that clears `isPresented` then drops an alert the test reopened in between (TAL-3059).
    @MainActor
    func tapAlert(
        _ title: String,
        in alert: UIAlertController,
        dismiss: @MainActor (UIAlertController, @escaping () -> Void) -> Void = { alert, completion in
            alert.dismiss(animated: false, completion: completion)
        },
        file: StaticString = #filePath,
        line: UInt = #line
    ) async {
        guard let action = alert.actions.first(where: { $0.title == title }),
              let handler = action.value(forKey: "handler") else {
            return XCTFail("The alert offers no \(title)", file: file, line: line)
        }
        typealias Handler = @convention(block) (UIAlertAction) -> Void
        let window = alert.viewIfLoaded?.window
        var acted = false
        dismiss(alert) {
            unsafeBitCast(handler as AnyObject, to: Handler.self)(action)
            acted = true
        }
        let finished = await awaitCondition { acted }
        XCTAssertTrue(finished, "The alert never finished dismissing for \(title)", file: file, line: line)
        if let window { commitDisplay(of: window) }
    }

    /// What a failing test was showing, once it has failed.
    @MainActor
    func attachFailureScreenshot(_ window: UIWindow, name: String) {
        guard (testRun?.totalFailureCount ?? 0) > 0 else { return }
        attachWindowImage(window, name: name, lifetime: .deleteOnSuccess)
    }

    @MainActor
    private func attachWindowImage(_ window: UIWindow, name: String, lifetime: XCTAttachment.Lifetime) {
        let attachment = XCTAttachment(image: UIGraphicsImageRenderer(size: window.bounds.size).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        })
        attachment.name = name
        attachment.lifetime = lifetime
        add(attachment)
    }

    /// `window`'s committed frame, drawn at `scale` with 8-bit channels, for tests that read its pixels. It waits for the
    /// display to commit and then draws the frame already on screen. A drawing after screen updates makes the
    /// simulator's render server snapshot the window again: on a hosted runner it kept about 36 MB per drawing, and
    /// SettingsPlacementHostedTests' 128 pixel reads took it past 1 GB, where reading the committed frame stays at
    /// 234 MB (TAL-2606).
    @MainActor
    func committedWindowImage(_ window: UIWindow, scale: CGFloat = 1) -> CGImage? {
        commitDisplay(of: window)
        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        format.preferredRange = .standard
        return UIGraphicsImageRenderer(size: window.bounds.size, format: format).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: false)
        }.cgImage
    }

    /// The bytes of each of `points` in `window`'s committed frame at 1x.
    @MainActor
    func windowPixels(_ window: UIWindow, at points: [CGPoint]) -> [[UInt8]] {
        guard let cgImage = committedWindowImage(window), let data = cgImage.dataProvider?.data,
              let bytes = CFDataGetBytePtr(data) else {
            return points.map { _ in [] }
        }
        let pixelBytes = cgImage.bitsPerPixel / 8
        return points.map { point in
            let offset = Int(point.y) * cgImage.bytesPerRow + Int(point.x) * pixelBytes
            return Array(UnsafeBufferPointer(start: bytes + offset, count: pixelBytes))
        }
    }

    /// Hosts `view` in a window of its own with animations off and returns the window, for tests that assert what a
    /// real screen lays out: which controls exist, their frames and traits, and what activating one does. The window's
    /// image is attached only when the test fails, and the window is hidden at teardown. A view's own window keeps it
    /// clear of the app's live root (TAL-690).
    @MainActor
    @discardableResult
    func hostWindow(
        _ view: some View,
        size: CGSize = HostedSize.phone,
        animationsEnabled: Bool = false,
        traits: (inout UITraitOverrides) -> Void = { _ in }
    ) throws -> UIWindow {
        _ = HostedAccessibility.enableAutomation
        let window = try HostedScene.window(size: size)
        // A synthetic phone window must not inherit the unfolded Duo/iPad scene's regular size class.
        window.traitOverrides.horizontalSizeClass = size.width >= 600 && size.height >= 600 ? .regular : .compact
        window.traitOverrides.verticalSizeClass = size.height >= 600 ? .regular : .compact
        traits(&window.traitOverrides)
        window.rootViewController = UIHostingController(rootView: view.transaction {
            $0.disablesAnimations = !animationsEnabled
            // Explicit withAnimation transactions survive disablesAnimations alone.
            if !animationsEnabled { $0.animation = nil }
        })
        let animated = UIView.areAnimationsEnabled
        UIView.setAnimationsEnabled(animationsEnabled)
        // Key and visible, so appearance callbacks reach the screen's view controllers as they do in the app.
        window.makeKeyAndVisible()
        window.layoutIfNeeded()
        settle()
        addTeardownBlock { [weak self] in
            MainActor.assumeIsolated {
                if window.rootViewController != nil {
                    self?.attachFailureScreenshot(window, name: "\(self?.name ?? "hosted") window")
                }
                HostedScene.dismantle(window)
                UIView.setAnimationsEnabled(animated)
            }
        }
        return window
    }

    /// Lets SwiftUI apply pending updates: a few run-loop turns, which is how long state changes and `.task` starts take
    /// to reach the hosted tree.
    @MainActor
    func settle(_ seconds: TimeInterval = 0.05, window: UIWindow? = nil) {
        if let window { commitDisplay(of: window) }
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }

    /// Renders `window` and runs the main-actor work it queued until `current()` has stayed unchanged for three hops,
    /// without waiting on a clock. Work a render queues can itself yield before it counts, so one hop is not enough; each
    /// hop also lets SwiftUI commit and start the tasks it queued. Reports whether the work went quiet within 50 hops.
    @MainActor
    func awaitRenderedQuiet<Value: Equatable>(in window: UIWindow, _ current: () -> Value) async -> Bool {
        window.layoutIfNeeded()
        let quietHops = 3
        var counted = current()
        var unchanged = 0
        // One run-loop pass commits SwiftUI's pending transaction; async code cannot run the loop directly.
        let runLoopPass = { RunLoop.current.run(until: Date()) }
        for _ in 0..<50 where unchanged < quietHops {
            runLoopPass()
            await Task.yield()
            window.layoutIfNeeded()
            let now = current()
            unchanged = now == counted ? unchanged + 1 : 0
            counted = now
        }
        return unchanged >= quietHops
    }

    /// Waits for `count` completed display updates in `scene`: each one has committed and drawn the work queued before
    /// it, and an `afterUpdateComplete` update link registered earlier has run at least once by the second.
    @MainActor
    func awaitDisplayUpdates(_ count: Int, in scene: UIWindowScene) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            var remaining = count
            var link: UIUpdateLink? = UIUpdateLink(windowScene: scene)
            link?.addAction(to: .afterUpdateComplete) { _, _ in
                remaining -= 1
                guard remaining == 0 else { return }
                link?.isEnabled = false
                link = nil
                continuation.resume()
            }
            link?.requiresContinuousUpdates = true
            link?.isEnabled = true
        }
    }

    /// Pumps the run loop until `condition` holds or `timeout` passes, and reports whether it held. Network-driven
    /// screens use it to wait for the in-process fixture's answers. It shares `awaitCondition`'s 10 s ceiling: a main
    /// thread a loaded runner held for 5 s used up a shorter deadline before the answers could land (TAL-2351).
    @MainActor
    @discardableResult
    func waitUntil(timeout: TimeInterval = 10, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() {
            if Date() >= deadline { return condition() }
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
        return true
    }
}

/// Reads a hosted window's accessibility tree, the same tree VoiceOver and XCUITest see, without OCR (TAL-856).
@MainActor
enum HostedAccessibility {
    /// SwiftUI builds its accessibility tree only while an assistive technology is on; XCUITest turns automation on for
    /// the App it drives. Hosted tests turn it on for their own process the same way, once (KIF's approach).
    static let enableAutomation: Void = {
        guard let library = dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW),
              let symbol = dlsym(library, "_AXSSetAutomationEnabled") else { return }
        typealias SetEnabled = @convention(c) (Int32) -> Void
        unsafeBitCast(symbol, to: SetEnabled.self)(1)
    }()

    /// Every accessibility element under `root`, depth first.
    static func elements(in root: NSObject) -> [NSObject] {
        _ = enableAutomation
        var found: [NSObject] = []
        visit(root, into: &found)
        return found
    }

    static func element(in root: NSObject, identifier: String) -> NSObject? {
        elements(in: root).first { self.identifier(of: $0) == identifier }
    }

    /// SwiftUI's elements answer `accessibilityIdentifier` without declaring `UIAccessibilityIdentification`.
    static func identifier(of element: NSObject) -> String? {
        let getter = NSSelectorFromString("accessibilityIdentifier")
        guard element.responds(to: getter) else { return nil }
        return element.perform(getter)?.takeUnretainedValue() as? String
    }

    static func element(in root: NSObject, label: String) -> NSObject? {
        elements(in: root).first { $0.accessibilityLabel == label }
    }

    static func elements(in root: NSObject, labelContaining text: String) -> [NSObject] {
        elements(in: root).filter { $0.accessibilityLabel?.contains(text) == true }
    }

    static func labels(in root: NSObject) -> [String] {
        elements(in: root).compactMap(\.accessibilityLabel)
    }

    /// Performs the element's default action, as a VoiceOver double tap does, then lets the result reach the tree.
    @discardableResult
    static func activate(_ element: NSObject) -> Bool {
        let handled: Bool
        if let item = element as? UIBarButtonItem {
            guard item.isEnabled else { return false }
            if let primary = item.primaryAction { return activate(primary) }
            guard let action = item.action else { return false }
            handled = UIApplication.shared.sendAction(action, to: item.target, from: item, for: nil)
        } else if let action = element as? UIAction {
            guard !action.attributes.contains(.disabled) else { return false }
            let control = UIControl()
            control.addAction(action, for: .primaryActionTriggered)
            control.sendActions(for: .primaryActionTriggered)
            handled = true
        } else if let control = element as? UIControl {
            guard control.isEnabled else { return false }
            if control.showsMenuAsPrimaryAction {
                control.performPrimaryAction()
            } else {
                control.sendActions(for: control.allControlEvents.contains(.primaryActionTriggered)
                    ? .primaryActionTriggered : .touchUpInside)
            }
            handled = true
        } else {
            handled = element.accessibilityActivate()
        }
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        return handled
    }

    private static func visit(_ object: NSObject, into found: inout [NSObject]) {
        // UIKit keeps offscreen hosts mounted. VoiceOver deliberately excludes their hidden accessibility subtrees.
        guard !object.accessibilityElementsHidden, (object as? UIView)?.isHidden != true else { return }
        if object.isAccessibilityElement { found.append(object) }
        if let children = object.accessibilityElements as? [NSObject], !children.isEmpty {
            children.forEach { visit($0, into: &found) }
            return
        }
        let count = object.accessibilityElementCount()
        if count != NSNotFound, count > 0 {
            (0..<count).compactMap { object.accessibilityElement(at: $0) as? NSObject }.forEach { visit($0, into: &found) }
            return
        }
        (object as? UIView)?.subviews.forEach { visit($0, into: &found) }
    }
}

extension UIView {
    /// Whether a view of `type` is anywhere under this one.
    func containsView<View: UIView>(ofType type: View.Type) -> Bool {
        firstView(ofType: type) != nil
    }

    /// The first view of `type` under this one, depth first.
    func firstView<View: UIView>(ofType type: View.Type, where predicate: (View) -> Bool = { _ in true }) -> View? {
        if let match = self as? View, predicate(match) { return match }
        for child in subviews {
            if let match = child.firstView(ofType: type, where: predicate) { return match }
        }
        return nil
    }

    /// Every view of `type` under this one, depth first.
    func views<View: UIView>(ofType type: View.Type, where predicate: (View) -> Bool = { _ in true }) -> [View] {
        ((self as? View).flatMap { predicate($0) ? [$0] : nil } ?? []) + subviews.flatMap { $0.views(ofType: type, where: predicate) }
    }
}

extension UIViewController {
    func firstDescendant<Controller: UIViewController>(ofType type: Controller.Type) -> Controller? {
        if let match = self as? Controller { return match }
        for child in children + [presentedViewController].compactMap({ $0 }) {
            if let match = child.firstDescendant(ofType: type) { return match }
        }
        return nil
    }
}

extension UIWindow {
    /// Every navigation stack in the window's hierarchy, each with its pushed pages.
    var navigationStacks: [UINavigationController] {
        var pending = rootViewController.map { [$0] } ?? []
        var result: [UINavigationController] = []
        while let current = pending.popLast() {
            if let stack = current as? UINavigationController { result.append(stack) }
            pending += current.children
        }
        return result
    }
}

/// A hosted window lays out the display it is sized for, whatever the device's posture (TAL-1547).
@MainActor
final class HostedWindowTests: XCTestCase {
    /// A closed iPhone Duo's cover places a vertical bar; an inner-display or phone window must not take it.
    func testAWindowSizedForAnotherDisplayTakesNoVerticalBar() throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the vertical-bar SDK") }
        for size in [HostedSize.phone, HostedSize.duoInnerLandscape] {
            let window = try hostWindow(Color.clear, size: size)
            let scene = try XCTUnwrap(window.windowScene)
            guard size != scene.coordinateSpace.bounds.size else { continue }
            XCTAssertEqual(window.traitCollection.verticalBarEdge, .unspecified,
                           "A \(size) window took its display's vertical bar")
        }
    }

    /// A window the size of its display is that display, bar and all.
    func testAWindowTheSizeOfItsDisplayKeepsItsVerticalBar() throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the vertical-bar SDK") }
        let probe = try hostWindow(Color.clear)
        let scene = try XCTUnwrap(probe.windowScene)
        let window = try hostWindow(Color.clear, size: scene.coordinateSpace.bounds.size)
        XCTAssertEqual(window.traitCollection.verticalBarEdge, scene.traitCollection.verticalBarEdge)
    }

    /// A simulator SpringBoard that restarts mid-run leaves the host running in the background, where no hosted window
    /// draws; the next hosted test brings it back instead of failing like every test after it (TAL-2347).
    func testAHostTheSystemSentToTheBackgroundIsBroughtBack() async throws {
        let scene = try HostedScene.current()
        // Goes to the Home Screen, as the Home button does. Opening another app instead slowed the rest of a CI shard.
        UIApplication.shared.perform(NSSelectorFromString("suspend"))
        let backgrounded = await awaitCondition { scene.activationState == .background }
        XCTAssertTrue(backgrounded, "Suspending left the host's scene \(scene.activationState.rawValue)")
        XCTAssertTrue(try HostedScene.current() === scene)
    }

    /// Losing the foreground during bundle or class warm-up (outside any test) must not mark the failure as reported:
    /// the first hosted test still fails by name with the scene states, and later hosted tests skip (TAL-3659).
    func testALostForegroundOutsideATestStillFailsTheFirstHostedTest() throws {
        XCTAssertEqual(HostedScene.activeTestCaseID, ObjectIdentifier(self),
                       "HostedTestBundle must track the running test case")
        // Verify the real host is in the foreground before replacing process-wide state so an unrecovered real
        // foreground loss fails this test rather than skipping under the simulated `.reportedByTest` marker.
        let liveScene = try HostedScene.current()
        let savedLoss = HostedScene.foregroundLoss
        let savedTest = HostedScene.activeTestCaseID
        defer {
            HostedScene.foregroundLoss = savedLoss
            HostedScene.activeTestCaseID = savedTest
        }

        // 1. Warm-up (outside any test) fails to find a foreground scene; a second warm-up call bails out immediately.
        HostedScene.foregroundLoss = .none
        HostedScene.activeTestCaseID = nil
        XCTAssertThrowsError(try HostedScene.current(connectedScenes: { [] }, reopen: { false }, timeout: 0))
        XCTAssertEqual(HostedScene.foregroundLoss, .outsideTest)
        var secondWarmupReads = 0
        XCTAssertThrowsError(try HostedScene.current(connectedScenes: {
            secondWarmupReads += 1
            return []
        }, reopen: { false }, timeout: 0)) { error in
            XCTAssertTrue(error is XCTSkip, "A second warm-up call after foreground loss must skip at once; got \(error)")
        }
        XCTAssertEqual(secondWarmupReads, 1, "Remaining warm-up calls must bail out after checking for a recovered scene")

        // 2. First hosted test starts while the host is still out of the foreground: it fails by name, not with XCTSkip.
        HostedScene.activeTestCaseID = ObjectIdentifier(self)
        var reported: [String] = []
        let expectForegroundFailure: (String) -> Void = { context in
            let options = XCTExpectedFailure.Options()
            options.isStrict = true
            options.issueMatcher = { issue in
                reported.append(issue.compactDescription)
                return issue.compactDescription.contains("The test host's scene never reached the foreground; scene states []")
            }
            XCTExpectFailure(context, options: options) {
                do {
                    _ = try HostedScene.current(connectedScenes: { [] }, reopen: { false }, timeout: 0)
                    XCTFail("Expected HostedScene.current to fail when no scene is in the foreground")
                } catch let skip as XCTSkip {
                    XCTFail("\(context) skipped instead of failing: \(skip.localizedDescription)")
                } catch {
                    // Expected XCTUnwrap failure error.
                }
            }
        }
        expectForegroundFailure("The first hosted test after a warm-up foreground loss")
        XCTAssertEqual(HostedScene.foregroundLoss, .reportedByTest)
        XCTAssertTrue(reported.last?.contains("The test host's scene never reached the foreground; scene states []") == true)

        // 3. Subsequent hosted tests skip immediately once a test has reported the lost foreground.
        XCTAssertThrowsError(try HostedScene.current(connectedScenes: { [] }, reopen: { false }, timeout: 0)) { error in
            XCTAssertEqual((error as? XCTSkip)?.message,
                           "An earlier hosted test failed because the test host left the foreground")
        }

        // 4. Returning to the foreground clears the lost-foreground state.
        XCTAssertTrue(try HostedScene.current(connectedScenes: { [liveScene] }, reopen: { false }, timeout: 0) === liveScene)
        XCTAssertEqual(HostedScene.foregroundLoss, .none)

        // 5. Losing the foreground during a test still fails that test once and skips the rest.
        expectForegroundFailure("A hosted test that loses the foreground mid-run")
        XCTAssertEqual(HostedScene.foregroundLoss, .reportedByTest)
        XCTAssertThrowsError(try HostedScene.current(connectedScenes: { [] }, reopen: { false }, timeout: 0)) { error in
            XCTAssertEqual((error as? XCTSkip)?.message,
                           "An earlier hosted test failed because the test host left the foreground")
        }
    }
}

extension HostedWindowTests {
    /// A closed Duo's hinge must not reach a hosted screen, whose first update would re-admit its layout mid-test.
    func testAHostedWindowReportsNoHinge() async throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the hinge SDK") }
        var hinges: [UIHinge] = []
        let window = try hostWindow(Color.clear, size: HostedSize.duoInnerLandscape)
        // The App's own kind of reader (`AppSidebarContainer`): SwiftUI's `onHingeChange` adds no `UIHingeInteraction` on
        // iOS 27.2 (TAL-3369). The system delivers a hinge after the first layout, so prove the reader cannot take one:
        // its interaction carries the ignoring handler.
        let reader = UIHingeInteraction { _, update in
            if let hinge = update.hinge { hinges.append(hinge) }
        }
        try XCTUnwrap(window.rootViewController?.view).addInteraction(reader)
        commitDisplay(of: window)
        XCTAssertTrue(HostedScene.silencedHingeInteractions.contains(reader), "A hosted window's hinge reader takes updates")
        XCTAssertEqual(hinges, [], "A hosted window read the device's hinge")
    }
}

/// Rendering a whole window took about a sixth of a run, so only a failing test pays for its image (TAL-1897).
@MainActor
final class HostedWindowFailureImageTests: XCTestCase {
    /// Reports a failure to `hostWindow`'s teardown without recording one, which would fail the run.
    private final class Run: XCTestCaseRun {
        nonisolated(unsafe) static var reportsAFailure = false
        override var totalFailureCount: Int { Self.reportsAFailure ? 1 : super.totalFailureCount }
    }

    private nonisolated(unsafe) var attached: [String] = []

    override var testRunClass: AnyClass? { Run.self }

    override func add(_ attachment: XCTAttachment) {
        attached.append(attachment.name ?? "")
        super.add(attachment)
    }

    /// Teardown blocks run last first, so this one sees what `hostWindow`'s attached.
    private func hostAWindow(reportingAFailure: Bool, expectedImages: Int) throws {
        addTeardownBlock { [self] in
            Run.reportsAFailure = false
            XCTAssertEqual(attached.count, expectedImages, "The test attached \(attached)")
        }
        Run.reportsAFailure = reportingAFailure
        try hostWindow(Color.clear)
    }

    func testAPassingTestAttachesNoImage() throws {
        try hostAWindow(reportingAFailure: false, expectedImages: 0)
    }

    func testAFailingTestAttachesItsWindowsImage() throws {
        try hostAWindow(reportingAFailure: true, expectedImages: 1)
    }

    func testPageMatrixAppliesTraitsAndOnlyKeepsRequestedScreenshots() async throws {
        try await renderHostedPage("matrix") { Text("Page") } inspect: { window, variant in
            XCTAssertEqual(window.bounds.size, variant.size)
            XCTAssertEqual(window.traitCollection.userInterfaceStyle, variant.style)
            XCTAssertEqual(window.traitCollection.preferredContentSizeCategory, variant.textSize)
            XCTAssertNotNil(HostedAccessibility.element(in: window, label: "Page"))
        }
        XCTAssertEqual(attached, keepsHostedScreenshots ? HostedVariant.gallery.map { "matrix-\($0.name)" } : [])
    }

    /// A simulator in dark mode turned a hosted screen dark, and its pixel check failed (TAL-3656).
    func testAHostedWindowStaysLightOnADarkDevice() throws {
        let scene = try HostedScene.current()
        scene.traitOverrides.userInterfaceStyle = .dark
        defer { scene.traitOverrides.remove(UITraitUserInterfaceStyle.self) }
        XCTAssertEqual(scene.traitCollection.userInterfaceStyle, .dark)
        XCTAssertEqual(try hostWindow(Color.clear).traitCollection.userInterfaceStyle, .light)
    }

    func testPageWaitsForLoadedRowsBeforeInspection() async throws {
        let host = "gallery-readiness-\(UUID().uuidString.lowercased()).test"
        let server = try XCTUnwrap(URL(string: "https://\(host)"))
        let requests = DeferredRequests()
        let previousHook = UITestURLSessionHook.configure
        DeferredMockURLProtocol.setOnRequest({ request in
            if request.request.url?.path == "/api/reasoning" {
                request.complete(withJSON: "{}")
            } else {
                _ = requests.append(request)
            }
        }, forHost: host)
        UITestURLSessionHook.configure = { $0.protocolClasses = [DeferredMockURLProtocol.self] }
        defer {
            UITestURLSessionHook.configure = previousHook
            DeferredMockURLProtocol.setOnRequest(nil, forHost: host)
        }

        var inspected = false
        var prepared = false
        var inspectedWhileHeld = false
        let render = Task {
            try await renderHostedPage("held-models", variants: [HostedVariant.gallery[0]]) {
                NavigationStack { ModelsSettingsView(server: server) }
            } prepare: { window in
                _ = try await self.requireElement(in: window) { $0.accessibilityLabel?.contains("fixture-model") == true }
                prepared = true
            } inspect: { _, _ in
                // Prepare returns only once the held response has drawn its rows.
                inspectedWhileHeld = inspectedWhileHeld || !prepared
                inspected = true
            }
        }
        defer { render.cancel() }
        let started = await awaitCondition { requests.count > 0 || inspected }
        XCTAssertTrue(started)
        for index in 0..<requests.count {
            let request = requests.request(at: index)
            if !request.isStopped { request.complete(withJSON: #"{"models":[],"default_model":"fixture-model"}"#) }
        }
        try await render.value
        XCTAssertTrue(inspected, "The loaded Models page was inspected")
        XCTAssertFalse(inspectedWhileHeld, "The gallery inspected the loading Models page before its held response arrived")
    }
}

/// `view`'s size at phone width, laid out with only an iPhone's 1 MB main-thread stack left: the simulator's 8 MB stack
/// hides an overflow a phone crashes on. Only the subject lays out there; waiting for a scene commit could run
/// unrelated App layouts on the reduced stack.
@MainActor
func layoutOnPhoneStack(_ view: some View) -> CGSize {
    let host = UIHostingController(rootView: view)
    let thread = pthread_self()
    let bottom = Int(bitPattern: pthread_get_stackaddr_np(thread)) - pthread_get_stacksize_np(thread)
    var size = CGSize.zero
    recurse(toStackLeft: 1_008 * 1024, above: bottom) { size = host.sizeThatFits(in: HostedSize.phone) }
    return size
}

@inline(never)
private func recurse(toStackLeft limit: Int, above bottom: Int, _ body: () -> Void) {
    var marker = 0
    let sp = withUnsafeMutablePointer(to: &marker) { Int(bitPattern: $0) }
    if sp - bottom > limit { recurse(toStackLeft: limit, above: bottom, body) } else { body() }
    withExtendedLifetime(marker) {}
}
