import CarPlay
import TalariaKit
import UIKit

/// Talaria on the car's screen (TAL-2269): opening it starts Talk mode in a new chat. `CarPlayTalkCoordinator` decides
/// what shows; this scene only turns its templates into CarPlay's.
final class CarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
    /// The signed-in server; `TalariaApp` sets it at launch.
    static var signedInServer: @MainActor () -> URL? = { nil }

    private let coordinator = CarPlayTalkCoordinator(talk: .shared, source: CarPlayServerChats(
        signedInServer: { CarPlaySceneDelegate.signedInServer() },
        makeList: { SessionListViewModel(server: $0, responseCache: .app(server: $0)) },
        makeChat: { ChatView.makeViewModel(session: $0, server: $1, sessionListOwner: $2) }
    ))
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

    func contentStyleDidChange(_ contentStyle: UIUserInterfaceStyle) {
        interface?.appearanceChanged(isDark: contentStyle != .light)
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
    private var shownState: CarPlayVoiceState?
    private var resumeOffered = false
    private var isDark: Bool
    /// What the voice control screen's rings were drawn with.
    private var drawnStyle: CarPlayRingStyle?

    init(controller: CPInterfaceController) {
        self.controller = controller
        isDark = controller.carTraitCollection.userInterfaceStyle != .light
        super.init()
        controller.delegate = self
    }

    /// The rings' look now: the car's scale and appearance, the accent and Reduce Motion, each read when they draw.
    private var ringStyle: CarPlayRingStyle {
        CarPlayRingStyle(
            scale: max(1, controller.carTraitCollection.displayScale), isDark: isDark,
            accentHex: UserDefaults.standard.string(forKey: HeaderLogoColor.storageKey) ?? HeaderLogoColor.defaultHex,
            holdsStill: UIAccessibility.isReduceMotionEnabled
        )
    }

    /// The car switched between light and dark: the voice control screen redraws its rings now if it shows, otherwise
    /// when it next appears or its alert closes.
    func appearanceChanged(isDark: Bool) {
        self.isDark = isDark
        redrawIfRestyled()
    }

    /// A voice control state's image is fixed once the template exists, so a new look replaces the root and shows the
    /// same state on it, only while nothing covers it.
    private func redrawIfRestyled() {
        guard let voiceControl, controller.topTemplate === voiceControl, controller.presentedTemplate == nil,
              drawnStyle != ringStyle else { return }
        pendingState = shownState
        setRoot(.voiceControl)
    }

    var depth: Int { controller.templates.count }

    func setRoot(_ template: CarPlayTemplate) {
        controller.setRootTemplate(make(template), animated: false, completion: CarPlayTemplates.completion { [weak self] in
            guard let self, let state = pendingState else { return }
            pendingState = nil
            voiceControl?.activateVoiceControlState(withIdentifier: state.rawValue)
        })
    }

    func offerResume(_ offered: Bool) {
        resumeOffered = offered
        guard let bar = voiceControl as AnyObject as? CPBarButtonProviding else { return }
        bar.leadingNavigationBarButtons = CarPlayTemplates.leadingButtons(resume: offered) { [weak self] in self?.onAction?($0) }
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
        controller.dismissTemplate(animated: false, completion: CarPlayTemplates.completion { [weak self] in
            self?.controller.presentTemplate(presented, animated: true, completion: nil)
        })
    }

    func dismissPresented() {
        guard controller.presentedTemplate != nil else { return }
        controller.dismissTemplate(animated: true, completion: CarPlayTemplates.completion { [weak self] in
            self?.redrawIfRestyled()
        })
    }

    func show(_ state: CarPlayVoiceState) {
        shownState = state
        guard let voiceControl, controller.templates.contains(voiceControl) else { return pendingState = state }
        voiceControl.activateVoiceControlState(withIdentifier: state.rawValue)
    }

    nonisolated func templateDidAppear(_ aTemplate: CPTemplate, animated: Bool) {
        let shown = ObjectIdentifier(aTemplate)
        CarPlayTemplates.onMainActor { [weak self] in
            guard let self, let voiceControl, ObjectIdentifier(voiceControl) == shown else { return }
            onAction?(.voiceControlShown)
            redrawIfRestyled()
        }
    }

    // MARK: - Templates

    private func make(_ template: CarPlayTemplate) -> CPTemplate {
        let style = ringStyle
        let made = CarPlayTemplates.make(template, ring: style, resumes: resumeOffered) { [weak self] action in
            self?.onAction?(action)
        }
        if let voiceControl = made as? CPVoiceControlTemplate {
            self.voiceControl = voiceControl
            drawnStyle = style
        }
        return made
    }
}

/// The coordinator's templates as CarPlay's, with their buttons, rows and alert actions.
@MainActor
enum CarPlayTemplates {
    typealias Action = @MainActor @Sendable (CarPlayAction) -> Void
    typealias Work = @MainActor @Sendable () -> Void

    /// `ring` is the look of the voice control screen's rings; `resumes` adds Resume to its navigation bar.
    static func make(_ template: CarPlayTemplate, ring: CarPlayRingStyle, resumes: Bool = false, onAction: @escaping Action) -> CPTemplate {
        switch template {
        case .voiceControl:
            let voiceControl = CPVoiceControlTemplate(voiceControlStates: CarPlayVoiceState.allCases.map {
                voiceState($0, ring: ring, onAction: onAction)
            })
            // The SDK declares the bar buttons only for an iOS 26.4 deployment target; the template has them from 26.4,
            // which the voice-based conversational category needs anyway.
            if let bar = voiceControl as AnyObject as? CPBarButtonProviding {
                bar.leadingNavigationBarButtons = leadingButtons(resume: resumes, onAction: onAction)
            }
            return voiceControl
        case .chats(let rows):
            let items = rows.prefix(CPListTemplate.maximumItemCount).map { row in
                let item = CPListItem(text: row.title, detailText: nil)
                item.handler = rowHandler { onAction(.selectChat(row.id)) }
                return item
            }
            return CPListTemplate(title: CarPlayAction.openChats.title, sections: [CPListSection(items: Array(items))])
        case .alert(let text):
            let dismiss = CPAlertAction(title: CarPlayAction.dismissAlert.title, style: .cancel,
                                        handler: handler { onAction(.dismissAlert) })
            return CPAlertTemplate(titleVariants: [text], actions: [dismiss])
        }
    }

    /// Chats, then Resume while a muted Talk mode still thinks or speaks (TAL-3135).
    static func leadingButtons(resume: Bool, onAction: @escaping Action) -> [CPBarButton] {
        (resume ? [CarPlayAction.openChats, .resume] : [.openChats]).map { action in
            CPBarButton(title: action.title, handler: handler { onAction(action) })
        }
    }

    private static func voiceState(_ state: CarPlayVoiceState, ring style: CarPlayRingStyle,
                                   onAction: @escaping Action) -> CPVoiceControlState {
        let ring = CarPlayRing.image(for: state, style: style)
        let voiceState = CPVoiceControlState(identifier: state.rawValue, titleVariants: [state.title], image: ring.image,
                                             repeats: ring.repeats)
        if #available(iOS 26.4, *) {
            voiceState.actionButtons = state.actions.map { action in
                let button = CPButton(image: UIImage(systemName: action.symbolName) ?? UIImage(),
                                      handler: handler { onAction(action) })
                button.title = action.title
                return button
            }
        }
        return voiceState
    }

    // MARK: - Callbacks

    // CarPlay calls template handlers and the interface controller's completions on its XPC queue, not main
    // (TAL-3084). A closure formed on the main actor checks it is there when it starts, and traps, so every CarPlay
    // callback is formed in these nonisolated functions and hops to the main actor before it runs its work.

    /// Runs `work` on the main actor: at once when CarPlay calls on main, otherwise next on the main queue.
    nonisolated static func onMainActor(_ work: @escaping Work) {
        guard Thread.isMainThread else { return DispatchQueue.main.async { MainActor.assumeIsolated(work) } }
        MainActor.assumeIsolated(work)
    }

    /// A button's or alert action's handler.
    nonisolated static func handler<Sender>(_ work: @escaping Work) -> (Sender) -> Void {
        { _ in onMainActor(work) }
    }

    /// A list row's handler, which tells CarPlay it finished once `work` has run.
    nonisolated static func rowHandler(_ work: @escaping Work) -> (any CPSelectableListItem, @escaping () -> Void) -> Void {
        { _, finished in
            // CarPlay's completion block may be called from any thread.
            nonisolated(unsafe) let finished = finished
            onMainActor {
                work()
                finished()
            }
        }
    }

    /// A completion for `CPInterfaceController`'s template changes.
    nonisolated static func completion(_ work: @escaping Work) -> (Bool, (any Error)?) -> Void {
        { _, _ in onMainActor(work) }
    }
}

/// What the CarPlay rings draw with.
struct CarPlayRingStyle: Equatable, Sendable {
    var scale: CGFloat
    var isDark: Bool
    var accentHex: String
    /// Reduce Motion: every state holds one frame.
    var holdsStill: Bool
}

/// Talk mode's ring on the voice control screen (TAL-3084). CarPlay takes an image for each state, never a live view,
/// so each ring is pre-rendered: `TalkModeRing` drawn as `TalkModeRingView` draws it, one looping cycle while Talk mode
/// listens, thinks or speaks, and the muted ring's still frame under `mic.slash` once it is paused or has ended.
enum CarPlayRing {
    /// CarPlay's largest voice control image, in points.
    static let side: CGFloat = 150
    /// One loop; CarPlay plays cycles of 0.3 to 5 s. Over 2.5 s the bars' two waves land on different whole turns, two
    /// and one, so the ring never repeats within a loop, and the Thinking comet orbits once.
    static let cycle = 2.5
    /// 12 frames a second: few enough for CarPlay's XPC connection to carry with the template.
    static let frameCount = 30
    /// `TalkModeFullScreen`'s `mic.slash` beside its 300 pt iPhone ring, scaled to `side`.
    private static let glyphSize = side * 44 / 300

    static func image(for state: CarPlayVoiceState, style: CarPlayRingStyle) -> (image: UIImage, repeats: Bool) {
        let ring = TalkModeRing.goal(for: state.ringState, isVoiced: false)
        let still = TalkModeRing.stillTime
        switch state {
        case .listening, .thinking, .speaking, .paused:
            guard style.holdsStill || state == .paused else {
                let frames = (0..<frameCount).map { loopFrame(state, at: Double($0) / Double(frameCount) * cycle, style: style) }
                return (UIImage.animatedImage(with: frames, duration: cycle) ?? frames[0], true)
            }
            let image = frame(ring, at: still, level: TalkModeRing.envelope(at: still), motion: .live, style: style,
                              slashed: state == .paused)
            return (image, false)
        case .ended:
            // Nothing is heard any more, so no level lifts the bars.
            return (frame(ring, at: still, level: 0, motion: .live, style: style, slashed: true), false)
        }
    }

    /// A moving state's ring `time` seconds into its loop; the loop's end draws its start.
    static func loopFrame(_ state: CarPlayVoiceState, at time: Double, style: CarPlayRingStyle) -> UIImage {
        let motion = TalkModeRing.Motion.looping(over: cycle)
        return frame(TalkModeRing.goal(for: state.ringState, isVoiced: false), at: time,
                     level: TalkModeRing.envelope(at: time, motion: motion), motion: motion, style: style)
    }

    private static func frame(_ ring: TalkModeRing, at time: Double, level: Double, motion: TalkModeRing.Motion,
                              style: CarPlayRingStyle, slashed: Bool = false) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = style.scale
        format.preferredRange = .standard
        return UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { context in
            let canvas = context.cgContext
            let unit = side / TalkModeRing.canvasSide
            let center = CGPoint(x: side / 2, y: side / 2)
            let ink = TalkModeRing.ink(isDark: style.isDark)
            let accent = HeaderLogoColor.rgbComponents(for: style.accentHex) ?? (1, 0.843, 0)
            func color(_ shade: Double, opacity: Double, keep: Double = 1) -> CGColor {
                let tone = ring.tone(ink: ink, accent: accent, shade: shade, opacity: opacity, keep: keep)
                return UIColor(red: tone.red, green: tone.green, blue: tone.blue, alpha: tone.opacity).cgColor
            }

            let glowOpacity = ring.glowOpacity(level: level)
            let glowColors = TalkModeRing.glowStops.map { color(TalkModeRing.glowShade, opacity: glowOpacity, keep: 1 - $0) }
            if let glow = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: glowColors as CFArray,
                                     locations: TalkModeRing.glowStops.map { CGFloat($0) }) {
                canvas.drawRadialGradient(glow, startCenter: center, startRadius: TalkModeRing.glowInnerRadius * unit,
                                          endCenter: center, endRadius: TalkModeRing.glowOuterRadius * unit,
                                          options: .drawsBeforeStartLocation)
            }
            canvas.setLineWidth(TalkModeRing.lineWidth * unit)
            canvas.setLineCap(.round)
            for bar in ring.bars(at: time, level: level, motion: motion) {
                func point(_ radius: Double) -> CGPoint {
                    CGPoint(x: center.x + cos(bar.angle) * radius * unit, y: center.y + sin(bar.angle) * radius * unit)
                }
                canvas.setStrokeColor(color(bar.shade, opacity: bar.opacity))
                canvas.move(to: point(bar.innerRadius))
                canvas.addLine(to: point(bar.innerRadius + bar.length))
                canvas.strokePath()
            }

            guard slashed else { return }
            let traits = UITraitCollection(userInterfaceStyle: style.isDark ? .dark : .light)
            let gray = UIColor.systemGray.resolvedColor(with: traits)
            let configuration = UIImage.SymbolConfiguration(pointSize: glyphSize, weight: .light)
            guard let glyph = UIImage(systemName: "mic.slash", withConfiguration: configuration)?
                .withTintColor(gray, renderingMode: .alwaysOriginal) else { return }
            glyph.draw(at: CGPoint(x: (side - glyph.size.width) / 2, y: (side - glyph.size.height) / 2))
        }
    }
}

private extension CarPlayVoiceState {
    var ringState: TalkModeState {
        switch self {
        case .listening: .listening
        case .thinking: .thinking
        case .speaking: .speaking
        case .paused, .ended: .muted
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
