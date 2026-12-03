import SwiftUI
import TalariaKit

/// The item sibling of SettingsAccessoryRow, with a subtitle and custom leading content.
struct SettingsItemRow<Leading: View, Badges: View, Accessory: View>: View {
    let title: String
    var subtitle: String?
    var detail: String?
    var detailLineLimit: Int?
    /// A short trailing state, such as a count or the chosen value (TAL-2845).
    var value: String?
    var accessibilityIdentifier: String?
    var containsActions = false
    var isSelected = false
    var isLoading = false
    var selectedSystemImage = "checkmark"
    var accessorySystemImage: String? = nil
    @ViewBuilder var leading: Leading
    @ViewBuilder var badges: Badges
    @ViewBuilder var accessory: Accessory
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(title: String, subtitle: String? = nil, detail: String? = nil, detailLineLimit: Int? = 1, value: String? = nil,
         accessibilityIdentifier: String? = nil,
         containsActions: Bool = false, isSelected: Bool = false, isLoading: Bool = false,
         selectedSystemImage: String = "checkmark",
         accessorySystemImage: String? = nil,
         @ViewBuilder leading: () -> Leading = { EmptyView() },
         @ViewBuilder badges: () -> Badges = { EmptyView() },
         @ViewBuilder accessory: () -> Accessory = { EmptyView() }) {
        self.title = title
        self.subtitle = subtitle
        self.detail = detail
        self.detailLineLimit = detailLineLimit
        self.value = value
        self.accessibilityIdentifier = accessibilityIdentifier
        self.containsActions = containsActions
        self.isSelected = isSelected
        self.isLoading = isLoading
        self.selectedSystemImage = selectedSystemImage
        self.accessorySystemImage = accessorySystemImage
        self.leading = leading()
        self.badges = badges()
        self.accessory = accessory()
    }

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 10) { leading.foregroundStyle(.secondary); itemText }
                    HStack(spacing: 8) { valueText; badges; itemAccessory }
                }
            } else {
                HStack(spacing: 10) {
                    leading.foregroundStyle(.secondary)
                    itemText
                    valueText
                    badges
                    itemAccessory
                }
            }
        }
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: containsActions ? .contain : .combine)
        .indexedSettingsRow(title: title, identifier: accessibilityIdentifier)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    @ViewBuilder
    private var valueText: some View {
        if let value, !value.isEmpty {
            Text(value)
                .font(AppFont.subheadline())
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
    }

    private var itemAccessory: some View {
        Group {
            if isLoading {
                ProgressView().controlSize(.small)
            } else if isSelected {
                Image(systemName: selectedSystemImage).foregroundStyle(Color.accentColor).accessibilityHidden(true)
            } else if let accessorySystemImage {
                Image(systemName: accessorySystemImage).foregroundStyle(.tertiary).accessibilityHidden(true)
            }
            accessory
        }
        .font(AppFont.caption(weight: .semibold))
    }

    private var itemText: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(AppFont.subheadline(weight: .medium))
                .foregroundStyle(.primary)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
            secondaryText(subtitle)
            secondaryText(detail, lineLimit: detailLineLimit)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func secondaryText(_ text: String?, lineLimit: Int? = 1) -> some View {
        if let text, !text.isEmpty {
            Text(text)
                .font(AppFont.caption())
                .foregroundStyle(.secondary)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : lineLimit)
        }
    }
}

/// TAL-2845: the one icon a Settings root row leads with: a 17pt glyph on a 30pt rounded square at the default text
/// size, the same frame for every glyph, so wide and narrow symbols line their titles up.
struct SettingsIconTile: View {
    let systemImage: String
    /// One side for every tile, scaled with Dynamic Type so the glyph keeps pace with the row's title.
    @ScaledMetric(relativeTo: .body) private var side: CGFloat = 30

    var body: some View {
        Image(systemName: systemImage)
            .font(.system(size: side * 17 / 30))
            .foregroundStyle(.primary)
            .frame(width: side, height: side)
            .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .accessibilityHidden(true)
    }
}
