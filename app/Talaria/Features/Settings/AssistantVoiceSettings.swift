import SwiftUI
import TalariaKit

/// TAL-2859: Settings › Speech › Assistant voice, the profile's speaking voice as the server reports it: the engine, the
/// engine's API key (only whether one is set), and for ElevenLabs the voice and model. Listen speaks in it.
/// Every write is the store's optimistic update with rollback; the owner alone changes it (TAL-2201).
struct AssistantVoiceSection: View {
    let server: URL
    let canManage: Bool
    @Environment(ServerSettingsStore.self) private var store: ServerSettingsStore?
    @State private var audition = SpeechAudition()
    @State private var keyDraft: String?
    @State private var voiceIDDraft: String?
    @State private var removingKey = false

    private static let title = String(localized: "Assistant voice")

    var body: some View {
        Group {
            if let store {
                switch (store.speechVoice, store.speechVoicePhase) {
                case let (.some(voice), _):
                    rows(voice, store: store)
                case (nil, .loading):
                    SettingsSection(title: Self.title) {
                        HStack(spacing: 8) {
                            ProgressView()
                            Text("Loading assistant voice…").font(.caption).foregroundStyle(.secondary)
                        }
                        .accessibilityElement(children: .combine)
                    }
                case let (nil, .failed(message)):
                    SettingsSection(title: Self.title) {
                        SettingsErrorFootnote(SettingsErrorText(message))
                    }
                case (nil, _):
                    EmptyView()
                }
            }
        }
        .task { await store?.loadSpeechVoice() }
        .onDisappear { audition.stop() }
    }

    private func rows(_ voice: SpeechVoice, store: ServerSettingsStore) -> some View {
        SettingsSection(title: Self.title) {
            SettingsPickerRow(title: SettingsIndex.speechAssistantEngine.title, systemImage: "cpu",
                              selection: Binding(get: { voice.provider ?? "" }, set: { id in
                                  if !id.isEmpty, id != voice.provider { store.setSpeechEngine(id) }
                              }),
                              accessibilityIdentifier: SettingsIndex.speechAssistantEngine.id) {
                if voice.provider == nil { Text("Not set").tag("") }
                ForEach(voice.providers) { engine in Text(engine.label).tag(engine.id) }
            }
            .disabled(!canManage)
            if voice.keySupported { keyRow(voice, store: store) }
            if voice.voiceSupported { voiceRow(voice, store: store) }
            if voice.voiceSupported, !voice.modelOptions.isEmpty {
                SettingsPickerRow(title: SettingsIndex.speechAssistantModel.title, systemImage: "gauge.with.dots.needle.67percent",
                                  selection: Binding(get: { voice.modelId ?? "" }, set: { id in
                                      if id != voice.modelId { store.setSpeechModel(id) }
                                  }),
                                  accessibilityIdentifier: SettingsIndex.speechAssistantModel.id) {
                    ForEach(voice.modelOptions) { model in
                        Text(model.fastest ? String(localized: "\(model.label), fastest for Talk mode") : model.label).tag(model.id)
                    }
                }
                .disabled(!canManage)
            }
            if let error = audition.errorMessage { SettingsErrorFootnote(SettingsErrorText(error)) }
        } trailing: {
            // A profile that names no engine has nothing to sample: `/api/tts` refuses it.
            if voice.provider != nil {
                let playing = audition.playing == .sample
                SettingsButton(playing ? String(localized: "Stop the sample") : String(localized: "Play a sample of the assistant voice"),
                               systemImage: playing ? "stop.fill" : "play.fill", style: .bare,
                               identifier: "\(SettingsIndex.speechAssistantEngine.id)-sample") {
                    audition.toggleSample(String(localized: "This is how replies will sound."), client: APIClient(baseURL: server),
                                          after: { await store.settleWrites() })
                }
            }
        }
    }

    private func keyRow(_ voice: SpeechVoice, store: ServerSettingsStore) -> some View {
        let id = SettingsIndex.speechAssistantKey.id
        let engine = voice.providers.first { $0.id == voice.provider }?.label ?? voice.provider ?? ""
        return VStack(alignment: .leading, spacing: 8) {
            SettingsValueRow(title: SettingsIndex.speechAssistantKey.title, systemImage: "key",
                             hasInteractiveTrailingContent: canManage) {
                Text(voice.keySet ? String(localized: "Set") : String(localized: "Not set"))
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("\(id)-state")
                if canManage {
                    SettingsButton(voice.keySet ? String(localized: "Replace key") : String(localized: "Set key"),
                                   systemImage: voice.keySet ? "pencil" : "key", style: .bare, identifier: "\(id)-edit") {
                        keyDraft = keyDraft == nil ? "" : nil
                    }
                    if voice.keySet {
                        SettingsButton(String(localized: "Remove key"), systemImage: "trash", role: .destructive, style: .bare,
                                       identifier: "\(id)-remove") { removingKey = true }
                    }
                }
            }
            if let draft = keyDraft {
                SettingsTextFieldRow(title: String(localized: "New key"), text: Binding(get: { draft }, set: { keyDraft = $0 }),
                                     placeholder: String(localized: "\(engine) API key"), autocapitalization: .never,
                                     isSecure: true, submitLabel: .done, onSubmit: { saveKey(store) },
                                     accessibilityIdentifier: "\(id)-field") {
                    SettingsButton(String(localized: "Save key"), systemImage: "checkmark", style: .bare, identifier: "\(id)-save") {
                        saveKey(store)
                    }
                    .disabled(draft.trimmingCharacters(in: .whitespaces).isEmpty)
                    SettingsButton(String(localized: "Cancel"), systemImage: "xmark", style: .bare, identifier: "\(id)-cancel") {
                        keyDraft = nil
                    }
                }
            }
        }
        .confirmationDialog(String(localized: "Remove the \(engine) key?"), isPresented: $removingKey, titleVisibility: .visible) {
            Button(String(localized: "Remove key"), role: .destructive) { store.setSpeechKey(nil) }
        } message: {
            Text("The key is deleted from this profile's .env file.")
        }
    }

    private func saveKey(_ store: ServerSettingsStore) {
        guard let key = keyDraft?.trimmingCharacters(in: .whitespaces), !key.isEmpty else { return }
        keyDraft = nil
        store.setSpeechKey(key)
    }

    /// Picked from ElevenLabs search when the server offers it; otherwise typed as a voice ID.
    @ViewBuilder
    private func voiceRow(_ voice: SpeechVoice, store: ServerSettingsStore) -> some View {
        let id = SettingsIndex.speechAssistantVoice.id
        let title = SettingsIndex.speechAssistantVoice.title
        if voice.voiceSearchAvailable {
            NavigationLink {
                SpeechVoicePickerPage(server: server, current: voice.voiceId, voiceFilters: voice.voiceFilters) { picked in
                    store.setSpeechVoice(id: picked.voiceId, name: picked.name)
                }
            } label: {
                SettingsAccessoryRow(title: title, value: voice.voiceName ?? voice.voiceId ?? String(localized: "Default voice"),
                                     systemImage: "person.wave.2", accessibilityIdentifier: id)
            }
            .buttonStyle(.plain)
            .disabled(!canManage)
        } else {
            let draft = voiceIDDraft ?? voice.voiceId ?? ""
            SettingsTextFieldRow(title: title, text: Binding(get: { draft }, set: { voiceIDDraft = $0 }),
                                 placeholder: String(localized: "ElevenLabs voice ID"), autocapitalization: .never,
                                 submitLabel: .done, onSubmit: { saveVoiceID(voice, store: store) },
                                 systemImage: "person.wave.2", accessibilityIdentifier: "\(id)-field") {
                if canManage, voiceIDDraft != nil {
                    SettingsButton(String(localized: "Save voice"), systemImage: "checkmark", style: .bare, identifier: "\(id)-save") {
                        saveVoiceID(voice, store: store)
                    }
                }
            }
            .disabled(!canManage)
        }
    }

    private func saveVoiceID(_ voice: SpeechVoice, store: ServerSettingsStore) {
        let id = (voiceIDDraft ?? "").trimmingCharacters(in: .whitespaces)
        voiceIDDraft = nil
        if !id.isEmpty, id != voice.voiceId { store.setSpeechVoice(id: id, name: nil) }
    }
}

/// TAL-2859: ElevenLabs voices from the account or the public library, searched and filtered through the search field's
/// filter menu (as `SettingsModelPickerPage` does), each with its preview. Choosing one goes back to Speech.
struct SpeechVoicePickerPage: View {
    let current: String?
    let voiceFilters: SpeechVoice.Filters
    let onChoose: (SpeechVoicesPage.Voice) -> Void
    @State private var picker: SpeechVoicePicker
    @State private var audition = SpeechAudition()
    @State private var reads = ScreenReads()
    @Environment(\.dismiss) private var dismiss

    init(server: URL, current: String?, voiceFilters: SpeechVoice.Filters, picker: SpeechVoicePicker? = nil,
         onChoose: @escaping (SpeechVoicesPage.Voice) -> Void) {
        self.current = current
        self.voiceFilters = voiceFilters
        self.onChoose = onChoose
        _picker = State(initialValue: picker ?? SpeechVoicePicker(client: APIClient(baseURL: server)))
    }

    var body: some View {
        @Bindable var picker = picker
        SettingsPage(title: String(localized: "Choose a voice")) {
            SettingsPickerSearchField(text: $picker.searchText, prompt: "Search voices", clearLabel: "Clear voice search", trailing: {
                filterMenu
            })
            if let error = picker.errorMessage {
                SettingsErrorFootnote(SettingsErrorText(error))
            } else if picker.isLoading && picker.voices.isEmpty {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("Loading voices…").font(.caption).foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
            } else if picker.hasLoaded && picker.voices.isEmpty {
                Text("No voices match.").font(.subheadline).foregroundStyle(.secondary)
            }
            if let error = audition.errorMessage { SettingsErrorFootnote(SettingsErrorText(error)) }
            SettingsSection(title: String(localized: "Voices")) {
                ForEach(picker.voices) { voice in voiceRow(voice) }
                if picker.nextPage != nil {
                    SettingsButton(String(localized: "More voices"), systemImage: "chevron.down", style: .bare,
                                   identifier: "speech-voices-more") {
                        reads.start { await picker.loadMore() }
                    }
                    .disabled(picker.isLoading)
                    .frame(maxWidth: .infinity)
                }
            }
        }
        .task(id: picker.query) {
            // A typed search waits for a pause in typing; the opening list and a filter change load at once.
            if picker.query.query != nil { try? await Task.sleep(for: .milliseconds(300)) }
            guard !Task.isCancelled else { return }
            await picker.load()
        }
        .ownsReads(reads)
        .onDisappear { audition.stop() }
    }

    private var filterMenu: some View {
        @Bindable var picker = picker
        return Menu {
            SettingsPickerRow(title: String(localized: "Source"), systemImage: "tray.full", selection: $picker.source, isMenuItem: true) {
                Text("My voices").tag(SpeechVoicesQuery.Source.account)
                Text("Voice Library").tag(SpeechVoicesQuery.Source.library)
            }
            filterPicker(String(localized: "Gender"), systemImage: "person", selection: $picker.gender,
                         values: voiceFilters.gender, label: Self.genderLabel)
            filterPicker(String(localized: "Age"), systemImage: "calendar", selection: $picker.age,
                         values: voiceFilters.age, label: Self.ageLabel)
            filterPicker(String(localized: "Language"), systemImage: "globe", selection: $picker.language,
                         values: voiceFilters.language) { Locale.current.localizedString(forLanguageCode: $0) ?? $0 }
        } label: {
            Image(systemName: picker.isFiltered ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle")
                .frame(minWidth: 44, minHeight: 44)
        }
        .accessibilityLabel("Filter voices")
        .accessibilityIdentifier("speech-voices-filter")
    }

    private func filterPicker(_ title: String, systemImage: String, selection: Binding<String?>, values: [String],
                              label: @escaping (String) -> String) -> some View {
        SettingsPickerRow(title: title, systemImage: systemImage, selection: selection, isMenuItem: true) {
            Text("Any").tag(String?.none)
            ForEach(values, id: \.self) { value in Text(label(value)).tag(String?.some(value)) }
        }
    }

    private static func genderLabel(_ value: String) -> String {
        switch value {
        case "female": String(localized: "Female")
        case "male": String(localized: "Male")
        case "neutral": String(localized: "Neutral")
        default: value
        }
    }

    private static func ageLabel(_ value: String) -> String {
        switch value {
        case "young": String(localized: "Young")
        case "middle_aged": String(localized: "Middle-aged")
        case "old": String(localized: "Old")
        default: value
        }
    }

    private func voiceRow(_ voice: SpeechVoicesPage.Voice) -> some View {
        let playing = audition.playing == .preview(voiceID: voice.voiceId)
        return HStack(spacing: 4) {
            Button {
                audition.stop()
                onChoose(voice)
                dismiss()
            } label: {
                SettingsItemRow(title: voice.name, detail: voice.detail, isSelected: voice.voiceId == current)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(voice.name)
            .accessibilityValue(voice.detail ?? "")
            .accessibilityAddTraits(voice.voiceId == current ? .isSelected : [])
            .accessibilityIdentifier("speech-voice-row-\(voice.voiceId)")
            if voice.previewUrl != nil {
                SettingsButton(playing ? String(localized: "Stop the \(voice.name) preview") : String(localized: "Play the \(voice.name) preview"),
                               systemImage: playing ? "stop.fill" : "play.fill", style: .bare,
                               identifier: "speech-voice-preview-\(voice.voiceId)") {
                    audition.togglePreview(voice)
                }
            }
        }
    }
}
