import SwiftUI
import TalariaKit

struct SettingsButton: View {
    /// `tile` draws the glass square; `bare` draws only the glyph (or, without one, the title) in `tint`; `prominent` draws
    /// a white glyph on a 36pt `tint` circle (`RoundIconGlyph`), for a row's one main action. Both take a 44pt target.
    enum Style { case tile, bare, prominent }

    let title: String
    var systemImage: String?
    var role: ButtonRole?
    var isLoading = false
    var style = Style.tile
    var tint: Color?
    var identifier: String?
    let action: () -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    init(_ title: String, systemImage: String? = nil, role: ButtonRole? = nil, isLoading: Bool = false, style: Style = .tile,
         tint: Color? = nil, identifier: String? = nil, action: @escaping () -> Void) {
        self.title = title
        self.systemImage = systemImage
        self.role = role
        self.isLoading = isLoading
        self.style = style
        self.tint = tint
        self.identifier = identifier
        self.action = action
    }

    var body: some View {
        Group {
            if style == .tile {
                tile
            } else {
                let color = tint ?? (role == .destructive ? .red : .primary)
                Button(role: role, action: action) {
                    if style == .prominent {
                        RoundIconGlyph(systemImage: systemImage ?? "circle", fill: color, glyph: .white, isLoading: isLoading)
                    } else {
                        bare(color)
                    }
                }
                .buttonStyle(.borderless)
            }
        }
        .accessibilityLabel(title)
        .help(title)
        .indexedSettingsRow(title: title, identifier: identifier)
    }

    /// The glyph alone in `color`, or the title when the words carry what a glyph cannot, such as a version.
    private func bare(_ color: Color) -> some View {
        Group {
            if isLoading {
                ProgressView()
            } else if let systemImage {
                Image(systemName: systemImage)
                    .font(AppFont.body(weight: .semibold))
                    .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            } else {
                Text(title).font(AppFont.subheadline(weight: .semibold))
            }
        }
        .foregroundStyle(color)
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
    }

    private var tile: some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return Button(role: role, action: action) {
            Group {
                if isLoading {
                    ProgressView()
                } else if let systemImage {
                    Image(systemName: systemImage)
                        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                } else {
                    Text(title)
                }
            }
            .font(AppFont.subheadline(weight: .medium))
            .foregroundStyle(role == .destructive ? .red : .primary)
            .frame(maxWidth: systemImage == nil ? .infinity : 46)
            .frame(minHeight: 46)
            .background {
                shape.fill((role == .destructive ? Color.red : Color.primary).opacity(0.08))
            }
            .adaptiveGlass(
                .regular,
                isInteractive: true,
                tint: role == .destructive ? .red.opacity(0.08) : nil,
                fallbackMaterial: .thinMaterial,
                in: shape
            )
            .overlay {
                shape
                    .stroke((role == .destructive ? Color.red : Color.primary).opacity(strokeOpacity), lineWidth: 0.7)
                    .allowsHitTesting(false)
            }
            .contentShape(shape)
        }
        .buttonStyle(.plain)
    }

    private var strokeOpacity: Double {
        colorSchemeContrast == .increased ? 0.24 : 0.12
    }
}

/// A glyph on a 36pt filled circle in a 44pt target: a Settings row's main action and the Updating sheet's actions.
struct RoundIconGlyph: View {
    let systemImage: String
    let fill: Color
    let glyph: Color
    var isLoading = false

    var body: some View {
        Group {
            if isLoading { ProgressView().tint(glyph) } else { Image(systemName: systemImage) }
        }
        .font(AppFont.body(weight: .semibold))
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .foregroundStyle(glyph)
        .frame(width: 36, height: 36)
        .background(Circle().fill(fill))
        .frame(width: 44, height: 44)
        .contentShape(Circle())
    }
}

/// A 7pt state dot before words that keep their own colour (design-system §Status text).
struct StateDot: View {
    let tint: Color

    var body: some View {
        Circle().fill(tint).frame(width: 7, height: 7).accessibilityHidden(true)
    }
}
