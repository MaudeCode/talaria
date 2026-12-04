import SwiftUI
import TalariaKit

/// SettingsValueRow's status sibling; SettingsStatusPill owns its tint treatment.
struct SettingsStatusRow: View {
    /// The one step left for this status, drawn as a bare icon button after the pill.
    struct Action {
        let title: String
        let systemImage: String
        let perform: () -> Void
    }

    let title: String
    let systemImage: String
    let status: String
    var tone: Color = .secondary
    var detail: String? = nil
    var isLoading = false
    var accessibilityIdentifier: String? = nil
    var action: Action? = nil

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        // At accessibility sizes the value row stacks its chip under the title; the action follows it.
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        layout {
            statusRow
            if let action {
                SettingsButton(action.title, systemImage: action.systemImage, style: .bare, tint: .accentColor, action: action.perform)
                    .environment(\.settingsIndexPage, nil)
            }
        }
    }

    private var statusRow: some View {
        SettingsValueRow(title: title, systemImage: systemImage) {
            HStack(spacing: 8) {
                if !status.isEmpty { SettingsStatusPill(label: status, tint: tone, lineLimit: nil) }
                if isLoading { ProgressView().accessibilityHidden(true) }
            }
        } supplementary: {
            if let detail {
                Text(detail)
                    .font(AppFont.footnote())
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .environment(\.settingsIndexPage, nil)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityValue(detail.map { "\(status)\n\($0)" } ?? status)
        .indexedSettingsRow(title: title, identifier: accessibilityIdentifier)
    }
}
