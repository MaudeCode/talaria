import SwiftUI
import UIKit
import TalariaKit

struct SettingsTextFieldRow<Trailing: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let title: String
    @Binding var text: String
    let placeholder: String
    var keyboardType: UIKeyboardType = .default
    var autocapitalization: TextInputAutocapitalization = .words
    var isSecure = false
    var submitLabel: SubmitLabel = .return
    var onSubmit: (() -> Void)? = nil
    var systemImage: String? = nil
    var accessibilityIdentifier: String? = nil
    /// Buttons after the field, such as Save and Cancel (TAL-2859: the assistant voice's key and voice ID).
    @ViewBuilder var trailing: Trailing

    init(title: String, text: Binding<String>, placeholder: String, keyboardType: UIKeyboardType = .default,
         autocapitalization: TextInputAutocapitalization = .words, isSecure: Bool = false, submitLabel: SubmitLabel = .return,
         onSubmit: (() -> Void)? = nil, systemImage: String? = nil, accessibilityIdentifier: String? = nil,
         @ViewBuilder trailing: () -> Trailing) {
        self.title = title
        _text = text
        self.placeholder = placeholder
        self.keyboardType = keyboardType
        self.autocapitalization = autocapitalization
        self.isSecure = isSecure
        self.submitLabel = submitLabel
        self.onSubmit = onSubmit
        self.systemImage = systemImage
        self.accessibilityIdentifier = accessibilityIdentifier
        self.trailing = trailing()
    }

    var body: some View {
        if accessibilityIdentifier == nil {
            row.indexedSettingsRow(title: title)
        } else {
            row
        }
    }

    private var row: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 6) {
                    titleLabel
                    HStack(spacing: 4) {
                        textField
                            .multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        trailing
                    }
                }
            } else {
                HStack(spacing: 12) {
                    titleLabel

                    Spacer(minLength: 12)

                    HStack(spacing: 4) {
                        textField
                            .multilineTextAlignment(.trailing)
                            .frame(maxWidth: 190)
                        trailing
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var titleLabel: some View {
        let label = Group {
            if let systemImage {
                SettingsRowLabel(title: title, systemImage: systemImage)
            } else {
                Text(title)
                    .font(AppFont.subheadline())
            }
        }
        if accessibilityIdentifier != nil {
            // As in `SettingsValueRow`: a row identifier would replace the field's and its buttons' own.
            label.accessibilityElement(children: .combine)
                .indexedSettingsRow(title: title)
        } else {
            label
        }
    }

    @ViewBuilder
    private var textField: some View {
        Group {
            if isSecure {
                SecureField(placeholder, text: $text)
            } else {
                TextField(placeholder, text: $text)
            }
        }
        .font(AppFont.subheadline())
        .textInputAutocapitalization(autocapitalization)
        .autocorrectionDisabled()
        .keyboardType(keyboardType)
        .submitLabel(submitLabel)
        .onSubmit { onSubmit?() }
        // The placeholder names an empty field only; the row's title names it always, as `SettingsPickerRow` does.
        .accessibilityLabel(title)
        .accessibilityIdentifier(accessibilityIdentifier ?? "")
    }
}

extension SettingsTextFieldRow where Trailing == EmptyView {
    init(title: String, text: Binding<String>, placeholder: String, keyboardType: UIKeyboardType = .default,
         autocapitalization: TextInputAutocapitalization = .words, isSecure: Bool = false, submitLabel: SubmitLabel = .return,
         onSubmit: (() -> Void)? = nil, systemImage: String? = nil, accessibilityIdentifier: String? = nil) {
        self.init(title: title, text: text, placeholder: placeholder, keyboardType: keyboardType,
                  autocapitalization: autocapitalization, isSecure: isSecure, submitLabel: submitLabel, onSubmit: onSubmit,
                  systemImage: systemImage, accessibilityIdentifier: accessibilityIdentifier) { EmptyView() }
    }
}
