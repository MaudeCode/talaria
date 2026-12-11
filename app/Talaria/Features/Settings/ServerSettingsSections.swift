import SwiftUI
import TalariaKit

/// Settings pages already share rows; this scope shares their server/profile read and writer.
struct ServerSettingsScope<Content: View>: View {
    @Environment(ServerSettingsStore.self) private var inherited: ServerSettingsStore?
    @State private var local: ServerSettingsStore
    private let loadsOnAppear: Bool
    private let content: (ServerSettingsStore) -> Content

    init(server: URL, loadsOnAppear: Bool = true, @ViewBuilder content: @escaping (ServerSettingsStore) -> Content) {
        _local = State(initialValue: ServerSettingsStore(client: APIClient(baseURL: server)))
        self.loadsOnAppear = loadsOnAppear
        self.content = content
    }

    var body: some View {
        let store = inherited ?? local
        content(store).environment(store)
            .task(id: loadsOnAppear) {
                if loadsOnAppear { await store.loadIfNeeded() }
            }
    }
}

extension SettingsCategory {
    /// Whether this page displays fields owned by `ServerSettingsStore` and should trigger its initial load.
    var loadsServerSettings: Bool {
        switch self {
        case .tools, .models, .system, .speech, .chats, .liveActivitiesAndWidgets, .providers, .navigation: true
        case .appearance, .notificationsAndHaptics, .profiles, .workspaces, .logs,
             .siriAndShortcuts, .servers, .dataAndStorage, .about, .developer: false
        }
    }
}

extension SettingsPane {
    var loadsServerSettings: Bool {
        switch self {
        case .indexed(let anchor): anchor.entry?.page.loadsServerSettings ?? anchor.category.loadsServerSettings
        case .toolCalls: true
        case .category(let category): category.loadsServerSettings
        case .userProfile, .appleAccount, .providerQuotaWidget, .sidebarQuotas, .widgetProfiles: false
        }
    }
}

/// Extends SettingsSection and its shared control rows for the server-owned preferences.
struct ServerSettingsSections: View {
    /// `titles` (System's Server behavior rows) and `liveActivity` are rows inside another page's section; the rest bring their own sections.
    enum Page { case tools, limits, titles, updates, toolCalls, liveActivity, talkMode }
    let page: Page
    @Environment(ServerSettingsStore.self) private var store: ServerSettingsStore?
    @Environment(\.settingsScrollAnchor) private var scrollAnchor

    var body: some View {
        if page == .tools, let store {
            toolsetSections(store)
        }
        if let store, let settings = store.settings {
            switch page {
            case .tools:
                // TAL-3129: server-owned credential source for x_search; hidden when null, absent, or unknown.
                if let value = settings.xSearchProvider, value != .other {
                    SettingsSection(
                        title: SettingsIndex.toolsXSearchProvider.section,
                        help: String(localized: "Choose whether X search prefers your xAI API key or xAI OAuth login. Auto uses the API key when both are configured.")
                    ) {
                        SettingsPickerRow(
                            title: SettingsIndex.toolsXSearchProvider.title, systemImage: "key",
                            selection: binding(\.xSearchProvider, value, store.setXSearchProvider),
                            accessibilityIdentifier: SettingsIndex.toolsXSearchProvider.id
                        ) {
                            Text("Auto").tag(XSearchProvider.auto)
                            Text("xAI API key").tag(XSearchProvider.xai)
                            Text("xAI OAuth").tag(XSearchProvider.xaiOAuth)
                        }
                    }
                }
                if let value = settings.agentApprovals {
                    SettingsSection(title: String(localized: "Approvals")) {
                        toggle(SettingsIndex.toolsAgentApprovals.titleResource, "checkmark.shield", \.agentApprovals, value,
                               "settings-tools-agent-approvals", store.setAgentApprovals)
                    }
                }
            case .limits:
                if settings.hasMaxTokens || settings.compressionPrepareAhead != nil {
                    SettingsSection(title: String(localized: "Limits")) {
                        if settings.hasMaxTokens {
                            SettingsTextFieldRow(
                                title: SettingsIndex.modelsMaxTokens.title,
                                text: Binding(get: { store.settings?.maxTokens.map(String.init) ?? "" },
                                              set: { store.setMaxTokensText($0) }),
                                placeholder: String(localized: "No limit"), keyboardType: .numberPad
                            )
                            .accessibilityIdentifier("settings-chat-max-tokens")
                        }
                        if let value = settings.compressionPrepareAhead {
                            toggle(SettingsIndex.modelsPrepareCompressionAhead.titleResource, "archivebox", \.compressionPrepareAhead, value,
                                   "settings-chat-compression-ahead", store.setCompressionPrepareAhead)
                        }
                    }
                }
            case .titles:
                // TAL-3130: when a new chat gets its generated title; the server decides each pass.
                if let value = settings.autoTitleTiming, value != .other {
                    SettingsPickerRow(
                        title: SettingsIndex.systemNameNewChats.title, systemImage: "character.cursor.ibeam",
                        selection: binding(\.autoTitleTiming, value, store.setAutoTitleTiming),
                        accessibilityIdentifier: SettingsIndex.systemNameNewChats.id
                    ) {
                        Text("Off").tag(AutoTitleTiming.off)
                        Text("When sent").tag(AutoTitleTiming.onSend)
                        Text("After first reply").tag(AutoTitleTiming.afterReply)
                        Text("When sent, then refine").tag(AutoTitleTiming.both)
                    }
                }
                if let value = settings.autoTitleRefreshEvery {
                    SettingsPickerRow(
                        title: SettingsIndex.systemRefreshTitlesEvery.title, systemImage: "textformat",
                        selection: binding(\.autoTitleRefreshEvery, value, store.setAutoTitleRefreshEvery),
                        accessibilityIdentifier: "settings-chat-title-refresh"
                    ) {
                        Text("Off").tag("0")
                        Text("5").tag("5")
                        Text("10").tag("10")
                        Text("20").tag("20")
                    }
                }
                // TAL-2336: off, Live Activities and push alerts name a call only by its kind.
                if let value = settings.activityCallDetails {
                    toggle(SettingsIndex.systemActivityCallDetails.titleResource, "iphone", \.activityCallDetails, value,
                           SettingsIndex.systemActivityCallDetails.id, store.setActivityCallDetails)
                }
            case .toolCalls:
                // TAL-2341: the switches the server applies to transcripts, split by what they affect.
                toolCallsSection(String(localized: "Tool rows"), settings, [
                    (.formattedToolResults, "text.alignleft"), (.inlineToolMedia, "photo"), (.toolRowOutcomes, "checkmark.circle"),
                    (.mergeRepeatedToolCalls, "square.stack"), (.liveToolProgress, "timer"), (.showToolLookups, "text.magnifyingglass")
                ])
                toolCallsSection(String(localized: "Around the chat"), settings, [
                    (.statusChipCurrentAction, "ellipsis.bubble"), (.turnSummary, "text.badge.checkmark"), (.explainApprovals, "text.bubble")
                ])
            case .talkMode:
                if let value = settings.talkThinkingSound {
                    SettingsSection(title: SettingsIndex.speechTalkThinkingSound.section) {
                        toggle(SettingsIndex.speechTalkThinkingSound.titleResource, "hourglass", \.talkThinkingSound, value,
                               SettingsIndex.speechTalkThinkingSound.id, store.setTalkThinkingSound)
                    }
                }
            case .liveActivity:
                // TAL-2341: off, Live Activities and push alerts name no call.
                if let value = settings.liveActivityCurrentTool {
                    toggle(SettingsIndex.liveActivitiesAndWidgetsCurrentCall.titleResource, "wrench.and.screwdriver", \.liveActivityCurrentTool, value,
                           SettingsIndex.liveActivitiesAndWidgetsCurrentCall.id, store.setLiveActivityCurrentTool)
                }
            case .updates:
                if settings.checkForUpdates != nil || settings.autoApplyUpdates != nil || settings.summarizeUpdatesAutomatically != nil
                    || settings.continueInterruptedChats != nil || settings.updateChannel != nil || settings.agentUpdateChannel != nil || settings.ignoreAgentUpdates != nil {
                    SettingsSection(title: String(localized: "Updates"),
                                    help: String(localized: "Talaria Web and Hermes Agent update separately. Each follows its own channel.")) {
                        if let value = settings.checkForUpdates {
                            toggle(SettingsIndex.systemCheckForUpdates.titleResource, "arrow.triangle.2.circlepath", \.checkForUpdates, value,
                                   "settings-system-check-updates", store.setCheckForUpdates)
                        }
                        if let value = settings.autoApplyUpdates {
                            toggle(SettingsIndex.systemApplyWebUpdatesAutomatically.titleResource, "arrow.down.circle", \.autoApplyUpdates, value,
                                   "settings-system-auto-apply", store.setAutoApplyUpdates)
                        }
                        if let value = settings.updateChannel, let channels = settings.updateChannels {
                            SettingsPickerRow(
                                title: SettingsIndex.systemWebChannel.title, systemImage: "network",
                                selection: binding(\.updateChannel, value, store.setUpdateChannel),
                                accessibilityIdentifier: "settings-system-web-channel", usesSegmentedControl: true, labelsSegmentedControl: true
                            ) {
                                ForEach(channels, id: \.self) { channel in
                                    Text(channelTitle(channel)).tag(channel)
                                }
                            }
                        }
                        if let value = settings.agentUpdateChannel {
                            // TAL-3126: render server-owned channels; older servers omit agent_update_channels and offer Stable/Experimental.
                            let channels = settings.agentUpdateChannels ?? ["stable", "experimental"]
                            SettingsPickerRow(
                                title: SettingsIndex.systemAgentChannel.title, systemImage: "cpu",
                                selection: binding(\.agentUpdateChannel, value, store.setAgentUpdateChannel),
                                accessibilityIdentifier: "settings-system-agent-channel", usesSegmentedControl: true, labelsSegmentedControl: true
                            ) {
                                ForEach(channels, id: \.self) { channel in
                                    Text(channelTitle(channel)).tag(channel)
                                }
                            }
                            .disabled(settings.agentChannelSelectable == false)
                        }
                        if let value = settings.ignoreAgentUpdates {
                            toggle(SettingsIndex.systemIgnoreAgentUpdates.titleResource, "bell.slash", \.ignoreAgentUpdates, value,
                                   "settings-system-ignore-agent", store.setIgnoreAgentUpdates)
                        }
                        if let value = settings.summarizeUpdatesAutomatically {
                            toggle(SettingsIndex.systemSummarizeUpdates.titleResource, "text.alignleft", \.summarizeUpdatesAutomatically, value,
                                   "settings-system-summarize", store.setSummarizeUpdatesAutomatically)
                        }
                        if let value = settings.continueInterruptedChats {
                            toggle(SettingsIndex.systemContinueInterruptedChats.titleResource, "clock.arrow.circlepath", \.continueInterruptedChats, value,
                                   "settings-system-continue-interrupted", store.setContinueInterruptedChats)
                        }
                    }
                }
            }
        }
        if let entry = requestedUnavailableSetting {
            let row = SettingsInfoRow(title: entry.title, value: String(localized: "Not available on this server"))
            switch page {
            case .titles, .liveActivity: row
            default: SettingsSection(title: entry.section) { row }
            }
        }
    }

    @ViewBuilder
    private func toolsetSections(_ store: ServerSettingsStore) -> some View {
        let rows = store.toolsetCatalog?.toolsets ?? []
        let available = rows.filter { $0.group == "available" }
        let unavailable = rows.filter { $0.group == "not_available" }
        if !available.isEmpty {
            SettingsSection(title: String(localized: "Toolsets")) {
                ForEach(available) { item in
                    toolsetToggle(item, store: store)
                }
            }
        }
        if !unavailable.isEmpty {
            SettingsSection(title: String(localized: "Not available")) {
                ForEach(unavailable) { item in
                    if item.selected == true || item.canDeselect == true {
                        toolsetToggle(item, store: store, status: item.localizedUnavailableReason)
                    } else {
                        SettingsInfoRow(title: item.name, value: item.localizedUnavailableReason)
                            .disabled(true)
                            .accessibilityIdentifier("settings-tools-toolset-\(item.name)")
                    }
                }
            }
        }
    }

    private func toolsetToggle(_ item: ToolsetChoice, store: ServerSettingsStore, status: String? = nil) -> some View {
        SettingsToggleRow(title: item.name, systemImage: "wrench.and.screwdriver",
                          isOn: Binding(get: { store.isToolsetEnabled(item) },
                                        set: { store.setToolsetDefault(name: item.name, enabled: $0) }),
                          accessibilityIdentifier: "settings-tools-toolset-\(item.name)", status: status)
            .disabled(item.canDeselect != true)
    }

    private var requestedUnavailableSetting: SettingsIndex? {
        guard let entry = scrollAnchor?.entry else { return nil }
        let settings = store?.settings
        let available: Bool
        if case .toolCalls = page, let setting = ToolCallSetting.allCases.first(where: { $0.index == entry }) {
            return settings?.toolCallSettings[setting] == nil ? entry : nil
        }
        switch (page, entry) {
        case (.tools, .toolsXSearchProvider): available = settings?.xSearchProvider.map { $0 != .other } ?? false
        case (.tools, .toolsAgentApprovals): available = settings?.agentApprovals != nil
        case (.limits, .modelsMaxTokens): available = settings?.hasMaxTokens == true
        case (.limits, .modelsPrepareCompressionAhead): available = settings?.compressionPrepareAhead != nil
        case (.titles, .systemNameNewChats): available = settings?.autoTitleTiming.map { $0 != .other } ?? false
        case (.titles, .systemRefreshTitlesEvery): available = settings?.autoTitleRefreshEvery != nil
        case (.liveActivity, .liveActivitiesAndWidgetsCurrentCall): available = settings?.liveActivityCurrentTool != nil
        case (.titles, .systemActivityCallDetails): available = settings?.activityCallDetails != nil
        case (.updates, .systemCheckForUpdates): available = settings?.checkForUpdates != nil
        case (.updates, .systemApplyWebUpdatesAutomatically): available = settings?.autoApplyUpdates != nil
        case (.updates, .systemContinueInterruptedChats): available = settings?.continueInterruptedChats != nil
        case (.updates, .systemSummarizeUpdates): available = settings?.summarizeUpdatesAutomatically != nil
        case (.updates, .systemWebChannel): available = settings?.updateChannel != nil && settings?.updateChannels != nil
        case (.updates, .systemAgentChannel): available = settings?.agentUpdateChannel != nil
        case (.updates, .systemIgnoreAgentUpdates): available = settings?.ignoreAgentUpdates != nil
        case (.talkMode, .speechTalkThinkingSound): available = settings?.talkThinkingSound != nil
        default: return nil
        }
        return available ? nil : entry
    }

    @ViewBuilder
    private func toolCallsSection(_ title: String, _ settings: SettingsResponse, _ rows: [(setting: ToolCallSetting, icon: String)]) -> some View {
        let shown = rows.filter { settings.toolCallSettings[$0.setting] != nil }
        if let store, !shown.isEmpty {
            SettingsSection(title: title) {
                ForEach(shown, id: \.setting) { row in
                    toggle(row.setting.index.titleResource, row.icon, \.toolCallSettings[row.setting], settings.toolCallSettings[row.setting] ?? false,
                           row.setting.index.id) { store.setToolCallSetting(row.setting, $0) }
                }
            }
        }
    }

    private func toggle(_ title: LocalizedStringResource, _ icon: String, _ path: KeyPath<SettingsResponse, Bool?>,
                        _ value: Bool, _ id: String,
                        _ save: @escaping (Bool) -> Task<Void, Never>) -> some View {
        SettingsToggleRow(title: String(localized: title), systemImage: icon, isOn: binding(path, value, save),
                          accessibilityIdentifier: id)
    }

    private func binding<Value>(_ path: KeyPath<SettingsResponse, Value?>, _ fallback: Value,
                                _ save: @escaping (Value) -> Task<Void, Never>) -> Binding<Value> {
        Binding(get: { store?.settings?[keyPath: path] ?? fallback }, set: { _ = save($0) })
    }

    private func channelTitle(_ channel: String) -> String {
        switch channel {
        case "stable": String(localized: "Stable")
        case "nightly": String(localized: "Nightly")
        case "canary": String(localized: "Canary")
        case "main": String(localized: "Main")
        case "experimental": String(localized: "Experimental")
        default: channel
        }
    }
}
