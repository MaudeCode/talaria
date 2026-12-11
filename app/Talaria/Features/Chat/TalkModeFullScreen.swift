import SwiftUI
import TalariaKit
import UIKit

/// Talk mode's full screen (TAL-1474), laid out from the window's size, the Duo's vertical bar and the hinge by
/// `TalkModeLayout`. Where the window has a vertical bar, Show chat, Mute and End are its items; elsewhere they are
/// the bottom row.
struct TalkModeFullScreen: View {
    let talk: TalkModeController
    let title: String
    let subtitle: String?
    let accentHex: String
    let hinge: SessionRunMonitor.HingeStatus?
    /// The side of the window's vertical bar, as the chat underneath read it when the full screen opened.
    let barEdge: HorizontalEdge?
    /// The chat's notice, which its own chip under the full screen cannot show, such as why the device voice speaks.
    var notice: ChatNotice?
    var dismissNotice: () -> Void = {}

    /// The mock's caption: 22 pt type on a 1.3 line height, scaled with Dynamic Type as `title2` is. The text style
    /// itself brings its own leading, which moves the lines off the mock's.
    @ScaledMetric(relativeTo: .title2) private var captionSize: CGFloat = 22
    private var captionLineHeight: CGFloat { captionSize * 1.3 }
    @State private var captionScroll = ScrollPosition(edge: .top)
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        GeometryReader { proxy in
            content(TalkModeLayout.resolve(window: proxy.size, barEdge: barEdge, hinge: hinge), window: proxy.size,
                    bottomInset: proxy.safeAreaInsets.bottom)
        }
        .ignoresSafeArea()
        .background(Color(.systemBackground))
        .modifier(TalkModeEntrance())
        .modifier(TalkModeMotion())
        .modifier(TalkModeBarItems(talk: talk, hasBar: barEdge != nil))
    }


    // MARK: - Arrangements

    @ViewBuilder
    private func content(_ layout: TalkModeLayout, window: CGSize, bottomInset: CGFloat) -> some View {
        let leading: CGFloat = barEdge == .leading ? TalkModeLayout.barWidth : 0
        let trailing: CGFloat = barEdge == .trailing ? TalkModeLayout.barWidth : 0
        let area = CGSize(width: window.width - leading - trailing, height: window.height)
        Group {
            switch layout.arrangement {
            case .phone: phone(layout, area: area)
            case .stacked: stacked(layout, area: area, bottomInset: bottomInset)
            case .sideBySide: sideBySide(layout, area: area, bottomInset: bottomInset)
            }
        }
        .frame(width: area.width, height: area.height)
        .padding(.leading, leading)
        .padding(.trailing, trailing)
    }

    /// The iPhone mock: each element at its own distance from the top, the controls 62 pt from the bottom. The caption
    /// takes the space between its top and the controls.
    private func phone(_ layout: TalkModeLayout, area: CGSize) -> some View {
        ZStack(alignment: .top) {
            titleBlock.padding(.top, TalkModePhoneMetrics.titleTop)
            ring(layout).padding(.top, TalkModePhoneMetrics.ringTop)
            stateWord
                .frame(height: 20)
                .padding(.top, TalkModePhoneMetrics.stateTop)
            VStack(spacing: 0) {
                caption(minHeight: TalkModePhoneMetrics.captionHeight)
                    .padding(.horizontal, TalkModePhoneMetrics.captionSideInset)
                    .padding(.bottom, TalkModeLayout.captionClearance)
                    .frame(maxHeight: .infinity, alignment: .top)
                noticeChip
                bottomRow.padding(.bottom, TalkModePhoneMetrics.controlsBottom)
            }
            .padding(.top, TalkModePhoneMetrics.captionTop)
        }
        .frame(width: area.width, height: area.height, alignment: .top)
    }

    /// The ring's group above the words' group; on the inner display the hinge zone between them.
    private func stacked(_ layout: TalkModeLayout, area: CGSize, bottomInset: CGFloat) -> some View {
        VStack(spacing: 0) {
            ringGroup(layout)
                .frame(height: layout.firstGroupLength ?? (layout.ringTopPadding + layout.ringSize))
            Color.clear.frame(height: layout.hingeGap)
            wordsGroup(layout, centersWords: false, bottomInset: bottomInset)
        }
    }

    /// The ring's group beside the words' group, the words centred on their side.
    private func sideBySide(_ layout: TalkModeLayout, area: CGSize, bottomInset: CGFloat) -> some View {
        HStack(spacing: 0) {
            if layout.ringIsTrailing {
                wordsGroup(layout, centersWords: true, bottomInset: bottomInset)
                    .frame(width: layout.firstGroupLength ?? area.width / 2)
                Color.clear.frame(width: layout.hingeGap)
                ringGroup(layout)
                    .frame(height: layout.ringTopPadding + layout.ringSize)
                    .frame(maxHeight: .infinity, alignment: .top)
            } else {
                ringGroup(layout)
                    .frame(width: layout.firstGroupLength ?? area.width / 2)
                Color.clear.frame(width: layout.hingeGap)
                wordsGroup(layout, centersWords: true, bottomInset: bottomInset)
            }
        }
    }

    private func ringGroup(_ layout: TalkModeLayout) -> some View {
        ZStack(alignment: .top) {
            ring(layout)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.top, layout.ringTopPadding)
            titleBlock.padding(.top, 30)
        }
    }

    /// The caption grows into the group's height; centred words keep clear of both ends so they stay centred. Where
    /// the bar holds the controls, the words end at the bottom safe area.
    private func wordsGroup(_ layout: TalkModeLayout, centersWords: Bool, bottomInset: CGFloat) -> some View {
        VStack(spacing: 0) {
            VStack(spacing: 10) {
                stateWord.frame(minHeight: 20)
                caption(minHeight: CGFloat(layout.captionLines) * captionLineHeight)
            }
            .frame(maxWidth: 420)
            .padding(centersWords ? .vertical : .bottom, TalkModeLayout.captionClearance)
            .frame(maxHeight: .infinity, alignment: centersWords ? .center : .top)
            noticeChip
            if layout.controls == .bottomRow {
                bottomRow.padding(.bottom, layout.bottomRowBottomMargin)
            }
        }
        .padding(.top, layout.wordsTopPadding)
        .padding(.bottom, layout.controls == .bottomRow ? 0 : bottomInset)
        .padding(.horizontal, layout.wordsSidePadding)
    }

    // MARK: - Elements

    private var titleBlock: some View {
        VStack(spacing: 1) {
            Text(title)
                .font(AppFont.callout(weight: .semibold))
                .foregroundStyle(Color(.label))
            if let subtitle, !subtitle.isEmpty {
                Text(subtitle)
                    .font(AppFont.caption())
                    .foregroundStyle(Color(.secondaryLabel))
            }
        }
        .lineLimit(1)
        .padding(.horizontal, 16)
    }

    private func ring(_ layout: TalkModeLayout) -> some View {
        TalkModeRingView(visual: talk.visual, level: { talk.level }, accentHex: accentHex)
            .frame(width: layout.ringSize, height: layout.ringSize)
            .overlay {
                Image(systemName: "mic.slash")
                    .font(.system(size: 44, weight: .light))
                    .foregroundStyle(Color(.systemGray))
                    .opacity(talk.state == .muted ? 1 : 0)
                    .animation(.easeInOut(duration: 0.2), value: talk.state)
            }
            .accessibilityElement()
            .accessibilityLabel(TalkModeControl.name)
            .accessibilityValue(talk.state.title)
    }

    private var stateWord: some View {
        Text(talk.state.title)
            .font(AppFont.subheadline(weight: .medium))
            .foregroundStyle(Color(.secondaryLabel))
            .accessibilityHidden(true)
    }

    /// The caption's words, from the top of at least `minHeight` while they fit, and scrolling once they outgrow the
    /// space the caption is offered (TAL-3133).
    private func caption(minHeight: CGFloat) -> some View {
        ViewThatFits(in: .vertical) {
            captionText
            ScrollView { captionText }
                .scrollBounceBehavior(.basedOnSize)
                .scrollPosition($captionScroll)
        }
        .frame(minHeight: minHeight, alignment: .top)
        .onChange(of: TalkModeCaptionShown(state: talk.state, caption: talk.caption)) { old, new in
            if let edge = TalkModeLayout.captionScrollEdge(from: (old.state, old.caption), to: (new.state, new.caption)) {
                captionScroll.scrollTo(edge: edge)
            }
        }
    }

    private var captionText: some View {
        Text(talk.caption)
            .font(.system(size: captionSize, weight: .semibold))
            .kerning(-0.2)
            .lineSpacing(captionSize * 0.3 - 4)
            .multilineTextAlignment(.center)
            .foregroundStyle(talk.captionIsDimmed ? TalkModePalette.dimmedCaption(colorScheme) : Color(.label))
            .animation(.easeInOut(duration: 0.2), value: talk.captionIsDimmed)
            .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private var noticeChip: some View {
        if let notice {
            NoticeChip(text: notice.text, level: notice.level, dismiss: dismissNotice)
                .frame(maxWidth: 420)
                .padding(.horizontal, 16)
                .padding(.bottom, 16)
                .transition(.opacity)
        }
    }

    private var bottomRow: some View {
        HStack(spacing: 30) {
            TalkModeRoundButton(kind: .showChat, isMuted: false, size: 64) { talk.setSize(.strip) }
            TalkModeRoundButton(kind: .mute, isMuted: talk.state == .muted, size: 64) { talk.toggleMute() }
            TalkModeRoundButton(kind: .end, isMuted: false, size: 64) { talk.end() }
        }
    }
}

/// Show chat and Mute share one glass, End stands apart in red: the Duo mock's bar. Its own modifier on only the
/// controller and whether a bar exists, with Talk mode's state read inside the Mute item, so the chat's redraws (a
/// turn's tokens, its new title) and the turn's states leave the bar alone and only Mute's own content changes, on
/// muting: each rebuild beside a Live Activity in the Duo's vertical island sent UIKit's bar layout round in a loop
/// until the watchdog killed the App (TAL-2916).
private struct TalkModeBarItems: ViewModifier {
    let talk: TalkModeController
    let hasBar: Bool

    func body(content: Content) -> some View {
        content.toolbar { if hasBar { items } }
    }

    @ToolbarContentBuilder
    private var items: some ToolbarContent {
        if #available(iOS 27.1, *) {
            // The mock rests these at the bar's far end, where the chat keeps Notifications (`.bottomBar`).
            ToolbarItem(placement: .bottomBar) {
                TalkModeActionButton(kind: .showChat, isMuted: false) { talk.setSize(.strip) }
                    .modifier(TalkModeEntrance(rises: false))
            }
            .axisBehavior(.verticalPreferred)
            ToolbarItem(placement: .bottomBar) {
                TalkModeBarMuteButton(talk: talk)
                    .modifier(TalkModeEntrance(rises: false))
            }
            .axisBehavior(.verticalPreferred)
            ToolbarSpacer(.fixed, placement: .bottomBar)
            ToolbarItem(placement: .bottomBar) {
                TalkModeActionButton(kind: .end, isMuted: false) { talk.end() }
                    .buttonStyle(.borderedProminent)
                    .tint(Color(.systemRed))
                    .modifier(TalkModeEntrance(rises: false))
            }
            .axisBehavior(.verticalPreferred)
        }
    }
}

/// The bar's Mute; muted fills the item, as the round Mute button fills on the iPhone.
private struct TalkModeBarMuteButton: View {
    let talk: TalkModeController

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        if talk.state == .muted {
            TalkModeActionButton(kind: .mute, isMuted: true) { talk.toggleMute() }
                .buttonStyle(.borderedProminent)
                .tint(TalkModePalette.mutedButton(colorScheme))
                .foregroundStyle(TalkModePalette.mutedGlyph(colorScheme))
        } else {
            TalkModeActionButton(kind: .mute, isMuted: false) { talk.toggleMute() }
        }
    }
}

/// The mock's `.voice` transition, opacity .28 s ease and a 48 pt rise .36 s on cubic-bezier(.2, .8, .2, 1), read
/// from the environment so only the content redraws: redrawing the toolbar mid-presentation, or moving the stack
/// that holds the Duo bar's items, sends UIKit's bar layout round in a loop on iOS 27.1.
struct TalkModeEntrance: ViewModifier {
    /// The longer of the two animations: the full screen is dismissed once it has faded out.
    static let longest = Duration.milliseconds(360)
    /// The content rises; the bar's items only fade.
    var rises = true

    @Environment(\.talkModeIsShown) private var isShown
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .opacity(isShown ? 1 : 0)
            .animation(.timingCurve(0.25, 0.1, 0.25, 1, duration: 0.28), value: isShown)
            .offset(y: isShown || reduceMotion || !rises ? 0 : 48)
            .animation(.timingCurve(0.2, 0.8, 0.2, 1, duration: 0.36), value: isShown)
    }
}

extension EnvironmentValues {
    /// False while Talk mode's full screen opens and closes.
    @Entry var talkModeIsShown = true
}

extension TalkModeController {
    var visual: TalkModeVisualState { TalkModeVisualState(state: state, isVoiced: isVoiced) }
}

/// A bar item: the icon alone, the system draws the glass.
private struct TalkModeActionButton: View {
    let kind: TalkModeControl
    let isMuted: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label(kind.label(isMuted: isMuted), systemImage: kind.symbol(isMuted: isMuted))
        }
        .help(Text(kind.label(isMuted: isMuted)))
    }
}

/// A filled circle with its icon: the full screen's bottom row (64 pt) and the strip's Mute and End (38 pt).
struct TalkModeRoundButton: View {
    let kind: TalkModeControl
    let isMuted: Bool
    let size: CGFloat
    let action: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Button(action: action) {
            Image(systemName: kind.symbol(isMuted: isMuted))
                .font(.system(size: kind.glyphSize(in: size), weight: kind.glyphWeight))
                .foregroundStyle(foreground)
                .frame(width: size, height: size)
                .background(background, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(kind.label(isMuted: isMuted)))
        .help(Text(kind.label(isMuted: isMuted)))
    }

    private var background: Color {
        switch kind {
        case .end: Color(.systemRed)
        case .mute where isMuted: TalkModePalette.mutedButton(colorScheme)
        case .showChat, .fullScreen, .mute: size >= 64 ? Color(.systemGray5) : Color(.systemGray4)
        }
    }

    private var foreground: Color {
        switch kind {
        case .end: .white
        case .mute where isMuted: TalkModePalette.mutedGlyph(colorScheme)
        case .showChat, .fullScreen, .mute: Color(.label)
        }
    }
}

/// The mock's colours that no system colour matches.
enum TalkModePalette {
    static func dimmedCaption(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0x6F / 255, green: 0x6F / 255, blue: 0x76 / 255)
            : Color(red: 0xA0 / 255, green: 0xA0 / 255, blue: 0xA5 / 255)
    }

    /// Muted's Mute button: the other appearance's sixth gray, light on dark and dark on light.
    static func mutedButton(_ scheme: ColorScheme) -> Color {
        Color(UIColor.systemGray6.resolvedColor(with: UITraitCollection(userInterfaceStyle: scheme == .dark ? .light : .dark)))
    }

    /// The glyph on Muted's Mute button.
    static func mutedGlyph(_ scheme: ColorScheme) -> Color { scheme == .dark ? .black : .white }
}

/// Shows its content from the start while it fits, and its end once it does not: the newest words of the strip's
/// line. The caller clips.
struct TalkModeNewestLayout: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let ideal = subviews.first?.sizeThatFits(.unspecified) ?? .zero
        return CGSize(width: proposal.width ?? ideal.width, height: proposal.height ?? ideal.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let subview = subviews.first else { return }
        let width = subview.sizeThatFits(ProposedViewSize(width: nil, height: bounds.height)).width
        subview.place(at: CGPoint(x: bounds.minX - max(0, width - bounds.width), y: bounds.midY),
                      anchor: .leading, proposal: ProposedViewSize(width: width, height: bounds.height))
    }
}

private struct TalkModeCaptionShown: Equatable {
    let state: TalkModeState
    let caption: String
}
