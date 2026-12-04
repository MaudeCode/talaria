import SwiftUI
import TalariaKit

/// Talk mode's strip inside the composer's card (TAL-1474): Full screen, the meter, the heard words or the state word,
/// Mute and End.
struct TalkModeStrip: View {
    let talk: TalkModeController
    let accentHex: String

    var body: some View {
        HStack(spacing: 10) {
            Button { talk.setSize(.full) } label: {
                Image(systemName: TalkModeControl.fullScreen.symbol(isMuted: false))
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(Color(.secondaryLabel))
                    .frame(width: 24, height: 30)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(TalkModeControl.fullScreen.label(isMuted: false)))
            .help(Text(TalkModeControl.fullScreen.label(isMuted: false)))

            TalkModeMeterView(visual: talk.visual, level: { talk.level }, accentHex: accentHex)
                .accessibilityElement()
                .accessibilityLabel(TalkModeControl.name)
                .accessibilityValue(talk.state.title)

            line
                .frame(maxWidth: .infinity, alignment: .leading)

            TalkModeRoundButton(kind: .mute, isMuted: talk.state == .muted, size: 38) { talk.toggleMute() }
            TalkModeRoundButton(kind: .end, isMuted: false, size: 38) { talk.end() }
        }
        .padding(.vertical, 9)
        .padding(.horizontal, 12)
        .frame(minHeight: 58)
        .modifier(TalkModeMotion())
    }

    /// The heard words while Listening, newest kept in view; otherwise the state word.
    @ViewBuilder
    private var line: some View {
        let heard = talk.state == .listening ? talk.caption : ""
        if heard.isEmpty {
            Text(talk.state.title)
                .font(AppFont.body())
                .foregroundStyle(Color(.secondaryLabel))
                .lineLimit(1)
                .accessibilityHidden(true)
        } else {
            TalkModeNewestLayout(axis: .horizontal) {
                Text(heard)
                    .font(AppFont.body())
                    .foregroundStyle(Color(.label))
                    .lineLimit(1)
                    .fixedSize()
            }
            .frame(height: 24)
            .padding(.leading, 8)
            .clipped()
            .mask {
                HStack(spacing: 0) {
                    LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing).frame(width: 8)
                    Color.black
                }
            }
            .padding(.leading, -8)
        }
    }
}
