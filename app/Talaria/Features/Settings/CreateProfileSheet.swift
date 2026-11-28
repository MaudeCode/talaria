import SwiftUI
import TalariaKit

struct CreateProfileSheet: View {
    let server: URL
    let canInheritCredentials: Bool
    /// Called with the server-reported profile on success (nil if the response
    /// omitted it); the picker reconciles with a fresh `/api/profiles` fetch.
    let onCreated: (ProfileSummary?) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var help: SettingsSectionHelp?
    @State private var name = ""
    @State private var cloneConfig = false
    @State private var inheritCredentials = false
    @State private var modelGroups: [ModelCatalogGroup] = []
    /// nil = "Use active profile default" (the webui form's empty option).
    @State private var selectedModel: ModelCatalogOption?
    @State private var baseURL = ""
    @State private var apiKey = ""
    @State private var isCreating = false
    @State private var errorMessage: String?
    @State private var confirmation: Confirmation?

    private enum Confirmation {
        case created(ProfileMutationResponse)
        case found(String)
        case unconfirmed(String)

        var title: LocalizedStringKey {
            switch self {
            case .created: "Profile Created"
            case .found: "Profile Exists"
            case .unconfirmed: "Creation Unconfirmed"
            }
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                if let confirmation {
                    confirmationSections(confirmation)
                } else {
                    creationFields
                }
            }
            // The receipt starts at its first row even when the form was scrolled.
            .id(confirmation != nil)
            .settingsSectionHelp($help)
            .disabled(isCreating)
            .navigationTitle(confirmation?.title ?? "New Profile")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if confirmation == nil {
                        Button("Cancel") { dismiss() }
                            .disabled(isCreating)
                    }
                }

                ToolbarItem(placement: .confirmationAction) {
                    if confirmation != nil {
                        Button("Done") { dismiss() }
                    } else if isCreating {
                        ProgressView()
                    } else {
                        Button("Create") {
                            Task { await create() }
                        }
                        .disabled(!ProfileNameRules.isValid(trimmedName) || hasInvalidBaseURL)
                    }
                }
            }
            .interactiveDismissDisabled(isCreating)
            .task { await loadModels() }
        }
        .adaptiveFormPresentation()
    }

    @ViewBuilder
    private var creationFields: some View {
        Section {
            TextField("Profile name", text: $name)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
        } header: {
            SettingsSectionHeader(title: String(localized: "Profile name")) {
                help = SettingsSectionHelp(
                    title: String(localized: "Profile name"),
                    message: String(localized: """
                    Lowercase letters, numbers, hyphens, and underscores; must start with a letter or number.
                    """)
                )
            }
        }

        Section {
            SettingsToggleRow(title: String(localized: "Clone config from active profile"),
                              systemImage: "doc.on.doc", isOn: $cloneConfig)
            if canInheritCredentials {
                SettingsToggleRow(title: String(localized: "Share main profile credentials"),
                                  systemImage: "key", isOn: $inheritCredentials)
            }
        } header: {
            if canInheritCredentials {
                SettingsSectionHeader(title: String(localized: "Profile setup")) {
                    help = SettingsSectionHelp(
                        title: String(localized: "Share main profile credentials"),
                        message: String(localized: "The main profile can supply API keys, account logins, model and voice settings. A model you select here takes precedence.")
                    )
                }
            }
        }

        Section {
            modelPicker
        } header: {
            SettingsSectionHeader(title: String(localized: "Model")) {
                help = SettingsSectionHelp(
                    title: String(localized: "Model"),
                    message: String(localized: "Choose from configured providers and models for this new profile.")
                )
            }
        }

        Section {
            TextField("Base URL", text: $baseURL)
                .keyboardType(.URL)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)

            SecureField("API key", text: $apiKey)
        } header: {
            SettingsSectionHeader(title: String(localized: "Connection")) {
                help = SettingsSectionHelp(title: String(localized: "Connection"),
                                           message: String(localized: "Optional. Base URL example: http://localhost:11434"))
            }
        } footer: {
            if hasInvalidBaseURL {
                Text("Base URL must start with http:// or https://.")
                    .foregroundStyle(.red)
            }
        }

        if let errorMessage {
            Section {
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
    }

    @ViewBuilder
    private func confirmationSections(_ confirmation: Confirmation) -> some View {
        switch confirmation {
        case let .created(response):
            if let inherited = response.inherited, !inherited.isEmpty {
                Section("Shared from the main profile") {
                    ForEach(inherited.indices, id: \.self) { index in
                        inheritedLabel(inherited[index])
                    }
                }
            }
            if let warnings = response.warnings, !warnings.isEmpty {
                Section("Setup Warnings") {
                    ForEach(warnings.indices, id: \.self) { index in
                        Text(verbatim: warnings[index])
                    }
                }
            }
        case let .found(name):
            Text("The profile \(name) exists, but its setup could not be confirmed.")
        case let .unconfirmed(name):
            Text("Check Profiles for \(name) before trying again.")
        }
    }

    private func inheritedLabel(_ item: String) -> Text {
        switch item {
        case "keys": Text("API keys")
        case "logins": Text("Account logins")
        case "model": Text("Model")
        case "voice": Text("Voice settings")
        default: Text(verbatim: item)
        }
    }

    private var modelPicker: some View {
        Picker("Model", selection: $selectedModel) {
            Text("Use active profile default")
                .tag(ModelCatalogOption?.none)

            ForEach(modelGroups) { group in
                Section(group.name) {
                    ForEach(group.models) { option in
                        Text(option.displayName)
                            .tag(Optional(option))
                    }
                }
            }
        }
        .pickerStyle(.menu)
    }

    // The webui lowercases the typed name before validating/submitting —
    // mirror that so "Work" creates "work" instead of dead-ending validation.
    private var trimmedName: String {
        name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private var trimmedBaseURL: String {
        baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var hasInvalidBaseURL: Bool {
        !trimmedBaseURL.isEmpty && !ProfileNameRules.isValidBaseURL(trimmedBaseURL)
    }

    private func loadModels() async {
        // Best-effort, like the webui form: on failure the picker simply keeps
        // only the "Use active profile default" option.
        guard let response = try? await APIClient(baseURL: server).models() else { return }
        modelGroups = response.catalogGroups
    }

    private func create() async {
        let profileName = trimmedName
        guard !isCreating, confirmation == nil, ProfileNameRules.isValid(profileName), !hasInvalidBaseURL else { return }

        isCreating = true
        errorMessage = nil
        var didDismissAfterCreation = false
        defer { if !didDismissAfterCreation { isCreating = false } }

        // Mirror the webui payload: a "default" provider id is not a real
        // provider selection and is dropped.
        let provider = selectedModel?.providerID
        let trimmedAPIKey = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)

        let client = APIClient(baseURL: server)
        do {
            let response = try await client.createProfile(
                name: profileName,
                cloneConfig: cloneConfig,
                defaultModel: selectedModel?.id,
                modelProvider: provider == "default" ? nil : provider,
                baseUrl: trimmedBaseURL.isEmpty ? nil : trimmedBaseURL,
                apiKey: trimmedAPIKey.isEmpty ? nil : trimmedAPIKey,
                inheritCredentials: canInheritCredentials && inheritCredentials
            )
            if let error = response.error?.trimmingCharacters(in: .whitespacesAndNewlines), !error.isEmpty {
                errorMessage = error
                return
            }
            if response.ok == false {
                errorMessage = String(localized: "Could Not Create Profile")
                return
            }

            onCreated(response.profile)
            if response.warnings?.isEmpty == false || response.inherited?.isEmpty == false {
                confirmation = .created(response)
            } else {
                didDismissAfterCreation = true
                dismiss()
            }
        } catch {
            if APIError.isDefinitiveWriteFailure(error) {
                errorMessage = error.localizedDescription
            } else if let profile = try? await client.profiles().profiles?.first(where: { $0.name == profileName }) {
                onCreated(profile)
                confirmation = .found(profileName)
            } else {
                confirmation = .unconfirmed(profileName)
            }
        }
    }
}
