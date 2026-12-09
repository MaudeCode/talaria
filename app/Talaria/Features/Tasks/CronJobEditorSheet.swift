import SwiftUI
import TalariaKit

struct CronJobEditorSheet: View {
    private let client: APIClient
    let title: String
    let saveTitle: String
    let isSaving: Bool
    let errorMessage: String?
    let allowsBlueprints: Bool
    let onSavePolicies: ((TaskPolicyPatch) async -> Void)?
    let onSave: (CronJobEditorDraft) async -> Bool

    @State private var draft: CronJobEditorDraft
    @State private var initialDraft: CronJobEditorDraft
    /// Model catalog, profile list, and skill list for the Configuration
    /// section. Loaded when this sheet opens, not when the task list appears.
    @State private var catalogs: CronJobEditorCatalogs
    @State private var isPresentingBlueprintPicker = false
    @State private var isPresentingModelPicker = false
    @State private var isPresentingSkillsPicker = false
    @Environment(\.dismiss) private var dismiss

    /// Server-provided deliver targets. A plain `let` so a re-init while the
    /// sheet is presented (options finishing their async load) swaps in the
    /// fresh list, unlike `@State draft`, which keeps the user's edits.
    private let serverDeliveryOptions: [CronDeliveryOption]?
    /// The draft's deliver and profile values when the editor opened; stable
    /// across re-inits because callers rebuild the same draft.
    private let initialDeliver: String
    private let initialProfile: String

    /// Picker rows recomputed from the live draft so a value typed while the
    /// options were still loading keeps a matching row, and the initial
    /// unknown/legacy value keeps its custom row even after the user selects
    /// another option. `nil` means fall back to free-text entry.
    private var deliverPickerOptions: [CronDeliverPickerOption]? {
        CronDeliverPicker.options(
            serverOptions: serverDeliveryOptions,
            currentValue: draft.deliver,
            initialValue: initialDeliver
        )
    }

    /// Same rule as the deliver picker: `nil` (profiles unavailable) falls
    /// back to free text, and an unknown saved profile keeps a custom row.
    private var profilePickerOptions: [CronDeliverPickerOption]? {
        CronProfilePicker.options(
            profiles: catalogs.profiles,
            currentValue: draft.profile,
            initialValue: initialProfile
        )
    }

    init(
        title: String,
        client: APIClient,
        draft: CronJobEditorDraft,
        baselineDraft: CronJobEditorDraft? = nil,
        saveTitle: String,
        isSaving: Bool,
        errorMessage: String?,
        deliveryOptions: [CronDeliveryOption]? = nil,
        allowsBlueprints: Bool = false,
        onSavePolicies: ((TaskPolicyPatch) async -> Void)? = nil,
        onSave: @escaping (CronJobEditorDraft) async -> Bool
    ) {
        self.client = client
        self.allowsBlueprints = allowsBlueprints
        self.title = title
        self.saveTitle = saveTitle
        self.isSaving = isSaving
        self.errorMessage = errorMessage
        self.onSavePolicies = onSavePolicies
        self.onSave = onSave
        self.serverDeliveryOptions = deliveryOptions
        self.initialDeliver = draft.deliver
        self.initialProfile = draft.profile
        _draft = State(initialValue: draft)
        var baseline = baselineDraft ?? draft
        baseline.responseWrapping = draft.responseWrapping
        baseline.toastNotifications = draft.toastNotifications
        baseline.notifyOnSuccess = draft.notifyOnSuccess
        baseline.notifyOnFailure = draft.notifyOnFailure
        _initialDraft = State(initialValue: baseline)
        _catalogs = State(initialValue: CronJobEditorCatalogs(client: client, includesBlueprints: allowsBlueprints))
    }

    var body: some View {
        NavigationStack {
            Form {
                if allowsBlueprints && !catalogs.blueprints.isEmpty {
                    Section {
                        Button("Start from a blueprint") {
                            catalogs.selectBlueprint(nil)
                            isPresentingBlueprintPicker = true
                        }
                    }
                }
                Section("Task") {
                    TextField("Name", text: $draft.name)

                    TextField("Prompt", text: $draft.prompt, axis: .vertical)
                        .lineLimit(3...8)

                    TextField("Schedule", text: $draft.schedule)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }

                Section("Delivery") {
                    if let deliverPickerOptions {
                        Picker("Deliver", selection: $draft.deliver) {
                            pickerRows(deliverPickerOptions)
                        }
                    } else {
                        TextField("Deliver", text: $draft.deliver)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }

                    if draft.notifyOnSuccess != nil {
                        Toggle("Notify on Success", isOn: Binding(
                            get: { draft.notifyOnSuccess ?? true },
                            set: { draft.notifyOnSuccess = $0 }
                        ))
                    }

                    if draft.notifyOnFailure != nil {
                        Toggle("Notify on Failure", isOn: Binding(
                            get: { draft.notifyOnFailure ?? true },
                            set: { draft.notifyOnFailure = $0 }
                        ))
                    }

                    Toggle("Toast Notifications", isOn: $draft.toastNotifications)
                        .disabled(draft.notifyOnSuccess == false && draft.notifyOnFailure == false)

                    if let wrapping = draft.responseWrapping {
                        SettingsPickerRow(
                            title: String(localized: "Wrap Output"), systemImage: nil,
                            selection: $draft.responseWrapping
                        ) {
                            ForEach([CronResponseWrapping.inherit, .on, .off], id: \.self) { choice in
                                Text(choice.title).tag(Optional(choice))
                            }
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel("Wrap Output")
                        .accessibilityValue(Text(wrapping.title))
                        .accessibilityIdentifier("task-wrap-output")
                    }
                }

                Section {
                    pickerRow("Skills", value: skillsTitle, detail: nil) {
                        isPresentingSkillsPicker = true
                    }

                    pickerRow(
                        "Model",
                        value: modelSelection?.displayName ?? String(localized: "Server Default"),
                        detail: modelSelection?.providerID
                    ) {
                        isPresentingModelPicker = true
                    }

                    // Binding the profile straight to the draft leaves model
                    // and provider untouched: upstream fills the model in
                    // from the profile only while the model is blank, so
                    // prefilling here would suppress the server's own choice.
                    if let profilePickerOptions {
                        Picker("Profile", selection: $draft.profile) {
                            pickerRows(profilePickerOptions)
                        }
                    } else {
                        TextField("Profile", text: $draft.profile)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                } header: {
                    Text("Configuration")
                } footer: {
                    if let catalogError = catalogs.errorMessage {
                        HStack(alignment: .firstTextBaseline) {
                            Text(verbatim: catalogError)
                                .foregroundStyle(.red)

                            Spacer(minLength: 8)

                            Button("Try Again") {
                                Task { await catalogs.load() }
                            }
                            .font(.footnote.weight(.semibold))
                        }
                    }
                }

                if let formMessage {
                    Section {
                        Text(formMessage)
                            .font(.footnote)
                            .foregroundStyle(messageColor)
                    }
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .task {
                await catalogs.load()
            }
            .sheet(isPresented: $isPresentingBlueprintPicker) {
                blueprintPicker
            }
            .sheet(isPresented: $isPresentingModelPicker) {
                ComposerModelPickerSheet(
                    client: client,
                    selectedModelID: draft.trimmedModel, selectedModelProviderID: draft.trimmedProvider,
                    selectedModelOptionID: draft.modelOptionID,
                    onSelect: { draft.applyModelSelection($0) }, requiresCustomProviderID: false,
                    onClear: { draft.applyModelSelection(nil) }
                )
            }
            .sheet(isPresented: $isPresentingSkillsPicker) {
                CronJobSkillsPickerSheet(
                    skills: catalogs.skills,
                    selection: draft.skills,
                    isLoading: catalogs.isLoading,
                    errorMessage: catalogs.skillsErrorMessage,
                    onRetry: { Task { await catalogs.load() } },
                    onToggle: { name in
                        draft.toggleSkill(name)
                    }
                )
            }
            .sheetActions(
                isEnabled: !isSaving && (policiesOnly != nil || draft.validationMessage == nil),
                isCancelEnabled: !isSaving,
                onCancel: { dismiss() },
                onConfirm: submit
            ) {
                if isSaving {
                    ProgressView()
                } else {
                    Text(saveTitle)
                }
            }
        }
        .adaptiveFormPresentation()
    }

    private func submit() {
        if let policiesOnly, let onSavePolicies {
            dismiss()
            Task { await onSavePolicies(policiesOnly) }
            return
        }
        var submitted = draft
        if submitted.responseWrapping == initialDraft.responseWrapping {
            submitted.responseWrapping = nil
        }
        let dismissOnSubmit = onSavePolicies != nil && !changedPolicies.isEmpty
        if dismissOnSubmit { dismiss() }
        Task {
            if await onSave(submitted), !dismissOnSubmit {
                dismiss()
            }
        }
    }

    private var blueprintPicker: some View {
        NavigationStack {
            Form {
                if let blueprint = catalogs.selectedBlueprint {
                    Section {
                        Text(verbatim: blueprint.description)
                        Text(verbatim: blueprint.scheduleLabel)
                            .foregroundStyle(.secondary)
                    }
                    Section {
                        ForEach(blueprint.slots) { slot in
                            let value = Binding(
                                get: { catalogs.blueprintValues[slot.name] ?? "" },
                                set: { catalogs.blueprintValues[slot.name] = $0 }
                            )
                            if slot.strict && !slot.options.isEmpty {
                                Picker(slot.label, selection: value) {
                                    Text("None").tag("")
                                    ForEach(slot.options, id: \.self) { option in
                                        Text(verbatim: option).tag(option)
                                    }
                                }
                            } else {
                                LabeledContent {
                                    TextField("", text: value, axis: .vertical)
                                        .lineLimit(1...4)
                                        .multilineTextAlignment(.trailing)
                                        .textInputAutocapitalization(.never)
                                        .autocorrectionDisabled()
                                        .accessibilityLabel(Text(verbatim: slot.label))
                                } label: {
                                    Text(verbatim: slot.label)
                                }
                            }
                            if !slot.help.isEmpty {
                                Text(verbatim: slot.help)
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    .disabled(catalogs.isFillingBlueprint)
                    if let error = catalogs.blueprintErrorMessage {
                        Section { Text(verbatim: error).foregroundStyle(.red) }
                    }
                    Section {
                        Button("Use blueprint") {
                            Task {
                                if let filled = await catalogs.fillBlueprint() {
                                    draft.applyBlueprint(filled)
                                    isPresentingBlueprintPicker = false
                                }
                            }
                        }
                        .disabled(catalogs.isFillingBlueprint)
                    }
                } else {
                    ForEach(catalogs.blueprints) { blueprint in
                        Button {
                            catalogs.selectBlueprint(blueprint)
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(verbatim: blueprint.title)
                                    if let plugin = blueprint.plugin {
                                        Text(verbatim: plugin)
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Text(verbatim: blueprint.description)
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                Text(verbatim: blueprint.scheduleLabel)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            .foregroundStyle(.primary)
                        }
                    }
                }
            }
            .navigationTitle(catalogs.selectedBlueprint?.title ?? String(localized: "Start from a blueprint"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { isPresentingBlueprintPicker = false }
                        .disabled(catalogs.isFillingBlueprint)
                }
                if catalogs.selectedBlueprint != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Back") { catalogs.selectBlueprint(nil) }
                            .disabled(catalogs.isFillingBlueprint)
                    }
                }
            }
            .interactiveDismissDisabled(catalogs.isFillingBlueprint)
        }
    }

    private var modelSelection: ModelCatalogOption? {
        draft.modelSelection(in: catalogs.modelGroups)
    }

    /// The selected names themselves rather than a count, so the row reads
    /// without opening the picker.
    private var skillsTitle: String {
        draft.skills.isEmpty ? String(localized: "None") : draft.skills.joined(separator: ", ")
    }

    private func pickerRows(_ options: [CronDeliverPickerOption]) -> some View {
        ForEach(options) { option in
            Group {
                if option.isCustom {
                    Text("\(option.label) (custom)")
                } else {
                    Text(option.label)
                }
            }
            .tag(option.value)
        }
    }

    /// A Form row that opens a picker sheet rather than pushing.
    private func pickerRow(
        _ label: LocalizedStringKey,
        value: String,
        detail: String?,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            LabeledContent {
                HStack(spacing: 6) {
                    VStack(alignment: .trailing, spacing: 1) {
                        Text(verbatim: value)
                            .foregroundStyle(.primary)

                        if let detail, !detail.isEmpty {
                            Text(verbatim: detail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .multilineTextAlignment(.trailing)
                    .lineLimit(2)

                    Image(systemName: "chevron.up.chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .accessibilityHidden(true)
                }
            } label: {
                Text(label)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(Text(verbatim: [value, detail].compactMap { $0 }.joined(separator: ", ")))
    }

    private var formMessage: String? {
        errorMessage ?? (policiesOnly == nil ? draft.validationMessage : nil)
    }

    private var changedPolicies: TaskPolicyPatch {
        TaskPolicyPatch(
            responseWrapping: draft.responseWrapping != initialDraft.responseWrapping ? draft.responseWrapping : nil,
            toastNotifications: draft.toastNotifications != initialDraft.toastNotifications ? draft.toastNotifications : nil,
            notifyOnSuccess: draft.notifyOnSuccess != initialDraft.notifyOnSuccess ? draft.notifyOnSuccess : nil,
            notifyOnFailure: draft.notifyOnFailure != initialDraft.notifyOnFailure ? draft.notifyOnFailure : nil
        )
    }

    private var policiesOnly: TaskPolicyPatch? {
        guard onSavePolicies != nil else { return nil }
        let patch = changedPolicies
        guard !patch.isEmpty else { return nil }
        var baseline = initialDraft
        if let wrapping = patch.responseWrapping { baseline.responseWrapping = wrapping }
        if let toast = patch.toastNotifications { baseline.toastNotifications = toast }
        if let onSuccess = patch.notifyOnSuccess { baseline.notifyOnSuccess = onSuccess }
        if let onFailure = patch.notifyOnFailure { baseline.notifyOnFailure = onFailure }
        return draft == baseline ? patch : nil
    }

    private var messageColor: Color {
        errorMessage == nil ? .secondary : .red
    }
}

extension CronResponseWrapping {
    var title: String {
        switch self {
        case .inherit: String(localized: "Profile Default")
        case .on: String(localized: "Wrap")
        case .off: String(localized: "Send as Written")
        }
    }
}
