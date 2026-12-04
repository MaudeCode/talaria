import SwiftUI
import TalariaKit

struct SettingsStatusPill: View {
    let label: String
    var tint: Color = .secondary
    var lineLimit: Int? = 1
    /// A glyph before the words, such as the check on "Up to date" (TAL-2847).
    var systemImage: String?
    /// A dot before the words for something waiting on the user, such as System's "Update" (TAL-2847 mock).
    var showsDot = false

    var body: some View {
        HStack(spacing: 4) {
            if showsDot { StateDot(tint: tint) }
            if let systemImage { Image(systemName: systemImage).accessibilityHidden(true) }
            Text(label)
        }
            .font(AppFont.caption(weight: .semibold))
            .foregroundStyle(tint)
            .lineLimit(lineLimit)
            .fixedSize(horizontal: false, vertical: true)
            .minimumScaleFactor(0.8)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Capsule(style: .continuous).fill(tint.opacity(0.12)))
    }
}
