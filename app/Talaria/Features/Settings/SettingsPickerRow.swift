import SwiftUI

struct SettingsPickerRow<SelectionValue: Hashable, Options: View>: View {
    let title: String
    let systemImage: String?
    @Binding var selection: SelectionValue
    @ViewBuilder let options: Options
    var accessibilityIdentifier: String? = nil
    var usesSegmentedControl = false
    /// Draws the row's label above its segmented control (TAL-2847: the update channels).
    var labelsSegmentedControl = false
    var isMenuItem = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(title: String, systemImage: String?, selection: Binding<SelectionValue>,
         accessibilityIdentifier: String? = nil, usesSegmentedControl: Bool = false, labelsSegmentedControl: Bool = false,
         isMenuItem: Bool = false,
         @ViewBuilder options: () -> Options) {
        self.title = title
        self.systemImage = systemImage
        _selection = selection
        self.accessibilityIdentifier = accessibilityIdentifier
        self.usesSegmentedControl = usesSegmentedControl
        self.labelsSegmentedControl = labelsSegmentedControl
        self.isMenuItem = isMenuItem
        self.options = options()
    }

    var body: some View {
        Group {
            if isMenuItem {
                Picker(title, selection: $selection) { options }
            } else if usesSegmentedControl && labelsSegmentedControl {
                // Beside its label when both fit, under it otherwise.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 12) {
                        segmentedLabel.lineLimit(1)
                        Spacer(minLength: 0)
                        segmented.fixedSize()
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        segmentedLabel
                        segmented
                    }
                    .padding(.vertical, 6)
                }
            } else if usesSegmentedControl {
                Picker(title, selection: $selection) { options }
                    .pickerStyle(.segmented)
            } else if dynamicTypeSize.isAccessibilitySize {
                stacked
            } else {
                // A value too long to sit beside its label (TAL-2859: "Flash v2.5, fastest for Talk mode") goes under it.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 12) {
                        label.lineLimit(1).fixedSize()
                        Spacer(minLength: 0)
                        picker
                    }
                    stacked
                }
            }
        }
        .indexedSettingsRow(title: title, identifier: accessibilityIdentifier)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    }

    private var stacked: some View {
        VStack(alignment: .leading, spacing: 8) {
            label
            picker
                // Native menu values ignore lineLimit and wrap at accessibility sizes.
                .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                .frame(maxWidth: .infinity, alignment: .trailing)
        }
    }

    private var label: some View {
        Group {
            if let systemImage {
                SettingsRowLabel(title: title, systemImage: systemImage)
            } else {
                Text(title)
            }
        }
        .accessibilityHidden(true)
    }

    /// UIKit's segments never take a SwiftUI identifier, so the spoken label carries the row's (TAL-2847).
    private var segmentedLabel: some View {
        SettingsRowLabel(title: title, systemImage: systemImage)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(title)
            .accessibilityIdentifier(accessibilityIdentifier ?? "")
    }

    private var segmented: some View {
        Picker(title, selection: $selection) { options }
            .pickerStyle(.segmented)
            .accessibilityLabel(title)
    }

    private var picker: some View {
        Picker(title, selection: $selection) { options }
            .pickerStyle(.menu)
            .labelsHidden()
            .tint(.secondary)
            .fixedSize()
            .layoutPriority(1)
            .accessibilityLabel(title)
    }
}
