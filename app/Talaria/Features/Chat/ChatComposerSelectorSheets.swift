import SwiftUI
import TalariaKit

/// The shared Settings picker in an interaction sheet; Settings keeps its pushed presentation.
struct ComposerModelPickerSheet: View {
    let client: APIClient
    var catalog: SettingsModelPickerViewModel? = nil
    let selectedModelID: String?
    let selectedModelProviderID: String?
    let selectedModelOptionID: String?
    var recentModelKeys: [ModelFavoriteKey] = []
    let onSelect: (ModelCatalogOption) -> Void
    var keepsSelectionOpen = false
    var requiresCustomProviderID = true
    var onClear: (() -> Void)? = nil
    var showsReasoningControl = false
    var selectedReasoningEffort: String? = nil
    var supportedReasoningEfforts: [String]? = nil
    var isOwnerChat = false
    var ownerReasoning: OwnerAttachment.ReasoningControl? = nil
    var isResettingReasoning = false
    var isEffortDisabled = false
    var isSelectionDisabled = false
    var errorMessage: String? = nil
    var onSelectReasoningEffort: (String?) -> Void = { _ in }
    var onSelectModelAndEffort: (ModelCatalogOption, String) -> Void = { _, _ in }

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            SettingsModelPickerPage(
                title: String(localized: "Choose Model"), server: client.baseURL, liveModels: true,
                isSelected: { $0.isSelected(optionID: selectedModelOptionID, modelID: selectedModelID, providerID: selectedModelProviderID) },
                isSavingModel: { _ in false }, isSaving: isSelectionDisabled, saveError: errorMessage,
                customHelp: String(localized: "Type a model ID exactly as the server expects it."),
                onSelect: { model, provider in select(ModelCatalogOption(id: model, displayName: model, providerID: provider)) },
                onSaveCustom: { _ in false },
                catalog: catalog ?? SettingsModelPickerViewModel(client: client, favorites: .shared, live: true), dismissesOnSelection: !keepsSelectionOpen,
                onSelectOption: { select($0) }, recentModelKeys: recentModelKeys,
                onSaveCustomOption: { model, provider in
                    guard let option = ComposerCustomModelOption.customOption(modelID: model, providerID: provider ?? "", requiresProviderID: requiresCustomProviderID) else { return false }
                    return select(option)
                }, customProviderID: selectedModelProviderID ?? "", requiresCustomProviderID: requiresCustomProviderID,
                modelEffortAction: modelEffortAction
            ) { _ in
                if showsReasoningControl || isOwnerChat {
                    SettingsSection(title: String(localized: "Options")) { effortRow }
                }
                if let onClear {
                    SettingsSection(title: String(localized: "Model")) {
                        Button {
                            onClear()
                            dismiss()
                        } label: {
                            SettingsItemRow(title: String(localized: "Server Default"), isSelected: selectedModelID == nil)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }

    private func select(_ option: ModelCatalogOption) -> Bool {
        onSelect(option)
        return true
    }

    private var effortTitle: String {
        if isResettingReasoning { return String(localized: "Profile Default") }
        if isOwnerChat {
            guard showsReasoningControl else { return String(localized: "Unavailable") }
            return selectedReasoningEffort.map(ReasoningEffortOption.title) ?? String(localized: "Provider Default")
        }
        return ReasoningEffortOption.summary(selectedEffort: selectedReasoningEffort, supportedEfforts: supportedReasoningEfforts, showsEffort: true)
            ?? String(localized: "Reasoning")
    }

    private var modelEffortAction: (String, (ModelCatalogOption) -> Void)? {
        guard !isEffortDisabled, let effort = selectedReasoningEffort, ownerReasoning?.canSet(effort) == true else { return nil }
        let title = ReasoningEffortOption.title(for: effort)
        return (String(localized: "Select with \(title) effort"), { onSelectModelAndEffort($0, effort) })
    }

    @ViewBuilder
    private var effortRow: some View {
        let options = isOwnerChat && (supportedReasoningEfforts?.isEmpty ?? true)
            ? [] : ReasoningEffortOption.options(forSupportedEfforts: supportedReasoningEfforts)
        if !showsReasoningControl || (options.count == 1 && !isOwnerChat) {
            SettingsValueRow(title: String(localized: "Effort"), systemImage: "brain") { Text(effortTitle).foregroundStyle(.secondary) }
                .disabled(!showsReasoningControl)
                .accessibilityIdentifier("composer-model-effort")
        } else {
            NavigationLink {
                SettingsPage(title: String(localized: "Effort")) {
                    if let errorMessage { SettingsErrorFootnote(SettingsErrorText(errorMessage)) }
                    if let deferred = ownerReasoning?.deferred {
                        let title = deferred.effort.map(ReasoningEffortOption.title) ?? String(localized: "Profile Default")
                        SettingsFootnote(String(localized: "Effort after this response: \(title)"))
                    }
                    SettingsSection(title: String(localized: "Effort")) {
                        ForEach(options) { option in
                            effortChoice(option.title, effort: option.id,
                                         selected: option.id == selectedReasoningEffort,
                                         enabled: ownerReasoning?.canSet(option.id) ?? !isOwnerChat)
                        }
                        if ownerReasoning?.canReset == true || isResettingReasoning {
                            effortChoice(String(localized: "Profile Default"), effort: nil,
                                         selected: isResettingReasoning, enabled: ownerReasoning?.canReset == true)
                        }
                    }
                }
            } label: {
                SettingsAccessoryRow(title: String(localized: "Effort"), value: effortTitle, systemImage: "brain")
            }
            .disabled(isEffortDisabled && !isOwnerChat)
            .accessibilityIdentifier("composer-model-effort")
        }
    }

    private func effortChoice(_ title: String, effort: String?, selected: Bool, enabled: Bool) -> some View {
        Button { onSelectReasoningEffort(effort) } label: {
            SettingsItemRow(title: title, isSelected: selected)
        }
        .buttonStyle(.plain)
        .disabled(isEffortDisabled || !enabled)
        .accessibilityIdentifier("composer-effort-\(effort ?? "reset")")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct WorkspacePickerRow: Identifiable, Hashable {
    var id: String { path }
    let path: String
    let name: String?
}

extension Array where Element == WorkspacePickerRow {
    func deduplicated() -> [WorkspacePickerRow] {
        var seen = Set<String>()
        return filter { seen.insert($0.path).inserted }
    }
}
