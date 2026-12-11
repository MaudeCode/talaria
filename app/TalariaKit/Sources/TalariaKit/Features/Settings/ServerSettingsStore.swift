import Foundation
import Observation

/// Like ModelsSettingsViewModel, retains newer choices over older full-response saves.
/// One instance belongs to a Settings visit and its active server/profile.
@MainActor
@Observable
public final class ServerSettingsStore {
    public private(set) var confirmedSettings: SettingsResponse?
    public private(set) var toolsetCatalog: ToolsetsCatalog?
    /// TAL-2845: the Settings root rows' server state, moved by the user's own toolset and update-check choices until
    /// the server's next overview counts them (optimistic update with rollback); nil until read and on an older server.
    public var overview: SettingsOverview? {
        guard var result = confirmedOverview else { return nil }
        // Each available toolset the user has turned on or off since the overview was read moves the count by one; a
        // refused choice leaves the toolset as the overview saw it, so the count follows the switch back.
        if let catalog = toolsetCatalog, let counted = overviewCountedToolsets {
            let delta = catalog.toolsets.filter { $0.available == true }.reduce(0) { sum, choice in
                sum + (isToolsetEnabled(choice) ? 1 : 0) - (counted.contains(choice.name) ? 1 : 0)
            }
            result.toolsEnabled = result.toolsEnabled.map { $0 + delta }
        }
        // With update checks off the server reports no pending update.
        if settings?.checkForUpdates == false { result.updatePending = false }
        return result
    }
    private var confirmedOverview: SettingsOverview?
    /// The toolsets that were on when the overview was read: the base the user's later choices move the count from.
    private var overviewCountedToolsets: Set<String>?
    public private(set) var errorMessage: String?
    public private(set) var isLoading = false

    private var overrides: [String: (id: UUID, apply: (inout SettingsResponse) -> Void)] = [:]
    /// TAL-2859: one per voice field (engine, key, voice, model), so a write to one never displaces another's.
    private var voiceOverrides: [String: (id: UUID, apply: (inout SpeechVoice) -> Void)] = [:]
    private var toolsetOverrides: [String: (id: UUID, enabled: Bool)] = [:]
    private var unresolved: [UUID: PartialKeyPath<ServerSettingsStore>] = [:]
    private var toolsetGeneration = 0
    private var overviewGeneration = 0
    private var speechVoiceGeneration = 0
    private var generation = 0
    private var pendingWrites = 0
    private var didLoad = false
    @ObservationIgnored private let client: APIClient
    @ObservationIgnored private var initialLoad: Task<Void, Never>?
    @ObservationIgnored private var writeTask: Task<Void, Never>?

    public init(client: APIClient) { self.client = client }

    public var settings: SettingsResponse? {
        guard var result = confirmedSettings else { return nil }
        for patch in overrides.values { patch.apply(&result) }
        return result
    }

    /// TAL-2859: the profile's speaking voice with the user's own unconfirmed choices applied (optimistic update with
    /// rollback); nil until read, on an older server and after a failed read.
    public var speechVoice: SpeechVoice? {
        guard var result = confirmedSpeechVoice else { return nil }
        for patch in voiceOverrides.values { patch.apply(&result) }
        return result
    }
    public private(set) var confirmedSpeechVoice: SpeechVoice?
    /// The voice read's own outcome: loading until the first answer, `unsupported` on a server without the route.
    public private(set) var speechVoicePhase = SpeechVoicePhase.loading
    public enum SpeechVoicePhase: Equatable, Sendable { case loading, loaded, unsupported, failed(String) }

    /// TAL-3050: renders the server-owned `shows_tools` field from `GET /api/settings/overview` whenever present.
    /// Keeps the old-server fallback only when `overview?.showsTools == nil` (remove once `shows_tools` ships in Stable).
    public var showsTools: Bool {
        if let showsTools = overview?.showsTools { return showsTools }
        guard confirmedSettings != nil || toolsetCatalog != nil else { return true }
        return settings?.agentApprovals != nil
            || settings?.xSearchProvider.map { $0 != .other } == true
            || toolsetCatalog?.toolsets.contains {
                $0.group == "available" || $0.group == "not_available"
            } == true
    }

    public func isToolsetEnabled(_ item: ToolsetChoice) -> Bool {
        toolsetOverrides[item.name]?.enabled ?? item.selected ?? false
    }

    public func loadIfNeeded() async {
        if let initialLoad { await initialLoad.value; return }
        guard !didLoad else { return }
        let task = Task { await load() }
        initialLoad = task
        await task.value
        didLoad = true
        initialLoad = nil
    }

    public func load() async {
        _ = await reloadSettings()
    }

    /// Returns once every queued write has settled, so a read or a server action sees what the display shows.
    public func settleWrites() async {
        while pendingWrites > 0 { await writeTask?.value }
    }

    /// Returns this read's result even when the store keeps a previously confirmed snapshot.
    func reloadSettings() async -> SettingsResponse? {
        await settleWrites()
        generation += 1
        let current = generation
        isLoading = true
        errorMessage = nil
        async let toolsets: Void = loadToolsets()
        defer { if generation == current { isLoading = false } }
        let response: SettingsResponse
        do {
            response = try await client.settings()
            guard generation == current else { return response }
            confirmedSettings = response
            clearResolvedOverrides(for: \.confirmedSettings)
        } catch {
            guard generation == current else { return nil }
            if !APIError.isCancellation(error) { errorMessage = error.localizedDescription }
            await toolsets
            return nil
        }
        await toolsets
        return response
    }

    /// The root reads this on appear and on return from a page. A failed read keeps the last values and shows no error:
    /// they decorate rows that still open their pages.
    public func loadOverview() async {
        overviewGeneration += 1
        let current = overviewGeneration
        guard let result = try? await client.settingsOverview(), overviewGeneration == current else { return }
        confirmedOverview = result
        overviewCountedToolsets = toolsetCatalog.map(Self.toolsetsOn)
    }

    private static func toolsetsOn(_ catalog: ToolsetsCatalog) -> Set<String> {
        Set(catalog.toolsets.filter { $0.available == true && $0.selected == true }.map(\.name))
    }

    private func loadToolsets() async {
        toolsetGeneration += 1
        let current = toolsetGeneration
        do {
            let catalog = try await client.toolsetDefaults()
            guard toolsetGeneration == current else { return }
            toolsetCatalog = catalog
            // An overview read before the catalog arrived counted the toolsets this catalog shows on.
            if confirmedOverview != nil, overviewCountedToolsets == nil { overviewCountedToolsets = Self.toolsetsOn(catalog) }
            clearResolvedOverrides(for: \.toolsetCatalog)
        } catch {
            guard toolsetGeneration == current, !APIError.isCancellation(error) else { return }
            errorMessage = error.localizedDescription
        }
    }

    public func loadSpeechVoice() async {
        await settleWrites()
        speechVoiceGeneration += 1
        let current = speechVoiceGeneration
        do {
            let voice = try await client.speechVoice()
            guard speechVoiceGeneration == current else { return }
            confirmedSpeechVoice = voice
            speechVoicePhase = .loaded
            clearResolvedOverrides(for: \.confirmedSpeechVoice)
        } catch {
            guard speechVoiceGeneration == current, !APIError.isCancellation(error) else { return }
            if case APIError.http(404, _) = error { speechVoicePhase = .unsupported }
            else if confirmedSpeechVoice == nil { speechVoicePhase = .failed(error.localizedDescription) }
        }
    }

    @discardableResult
    public func setSpeechEngine(_ provider: String) -> Task<Void, Never> {
        saveVoice("provider", { $0.provider = provider }) { try await self.client.setSpeechVoice(SpeechVoiceChange(provider: provider)) }
    }

    /// `name` is the one voice search showed; a typed ID has none.
    @discardableResult
    public func setSpeechVoice(id: String, name: String?) -> Task<Void, Never> {
        saveVoice("voice", { $0.voiceId = id; $0.voiceName = name }) {
            try await self.client.setSpeechVoice(SpeechVoiceChange(voiceId: id, voiceName: name))
        }
    }

    @discardableResult
    public func setSpeechModel(_ modelID: String) -> Task<Void, Never> {
        saveVoice("model", { $0.modelId = modelID }) { try await self.client.setSpeechVoice(SpeechVoiceChange(modelId: modelID)) }
    }

    /// Saves (`key`) or removes (`nil`) the engine's key; the page shows only whether one is set.
    @discardableResult
    public func setSpeechKey(_ key: String?) -> Task<Void, Never> {
        saveVoice("key", { $0.keySet = key != nil }) { try await self.client.setSpeechKey(key) }
    }

    private func saveVoice(
        _ field: String, _ apply: @escaping (inout SpeechVoice) -> Void, write: @escaping () async throws -> SpeechVoice
    ) -> Task<Void, Never> {
        let id = UUID()
        voiceOverrides[field] = (id, apply)
        speechVoiceGeneration += 1
        return enqueueWrite(id, snapshot: \.confirmedSpeechVoice) { try await write() } reconcile: {
            try await self.client.speechVoice()
        }
    }

    @discardableResult
    public func setToolsetDefault(name: String, enabled: Bool) -> Task<Void, Never> {
        let id = UUID()
        toolsetOverrides[name] = (id, enabled)
        toolsetGeneration += 1
        return enqueueWrite(id, snapshot: \.toolsetCatalog) {
            try await self.client.setToolsetDefault(name: name, enabled: enabled)
        } reconcile: {
            try await self.client.toolsetDefaults()
        }
    }

    @discardableResult
    public func setBotName(_ value: String) -> Task<Void, Never> {
        save("bot_name", \.botName, String(value.prefix(64)))
    }

    @discardableResult
    public func setAgentApprovals(_ value: Bool) -> Task<Void, Never> {
        save("agent_approvals", \.agentApprovals, value)
    }
    @discardableResult
    public func setCompressionPrepareAhead(_ value: Bool) -> Task<Void, Never> {
        save("compression_prepare_ahead", \.compressionPrepareAhead, value)
    }
    /// TAL-3129: chooses which credential source X search prefers for the active profile. Owner only.
    @discardableResult
    public func setXSearchProvider(_ value: XSearchProvider) -> Task<Void, Never> {
        save("x_search_provider", \.xSearchProvider, value)
    }
    @discardableResult
    public func setAutoTitleTiming(_ value: AutoTitleTiming) -> Task<Void, Never> {
        save("auto_title_timing", \.autoTitleTiming, value)
    }
    @discardableResult
    public func setAutoTitleRefreshEvery(_ value: String) -> Task<Void, Never> {
        save("auto_title_refresh_every", \.autoTitleRefreshEvery, value)
    }
    @discardableResult
    public func setCheckForUpdates(_ value: Bool) -> Task<Void, Never> {
        save("check_for_updates", \.checkForUpdates, value)
    }
    @discardableResult
    public func setAutoApplyUpdates(_ value: Bool) -> Task<Void, Never> {
        save("auto_apply_updates", \.autoApplyUpdates, value)
    }
    @discardableResult
    public func setSummarizeUpdatesAutomatically(_ value: Bool) -> Task<Void, Never> {
        save("summarize_updates_automatically", \.summarizeUpdatesAutomatically, value)
    }
    @discardableResult
    public func setUpdateChannel(_ value: String) -> Task<Void, Never> {
        save("update_channel", \.updateChannel, value)
    }
    @discardableResult
    public func setAgentUpdateChannel(_ value: String) -> Task<Void, Never> {
        save("agent_update_channel", \.agentUpdateChannel, value)
    }
    @discardableResult
    public func setIgnoreAgentUpdates(_ value: Bool) -> Task<Void, Never> {
        save("ignore_agent_updates", \.ignoreAgentUpdates, value)
    }
    @discardableResult
    public func setContinueInterruptedChats(_ value: Bool) -> Task<Void, Never> {
        save("continue_interrupted_chats", \.continueInterruptedChats, value)
    }
    /// TAL-2915: the next Talk mode conversation reads it back as `talk.thinkingSound`.
    @discardableResult
    public func setTalkThinkingSound(_ value: Bool) -> Task<Void, Never> {
        save("talk_thinking_sound", \.talkThinkingSound, value)
    }
    /// TAL-2331, TAL-2341: the server applies this switch to the transcripts it sends, so open chats reread theirs once the
    /// save settles.
    @discardableResult
    public func setToolCallSetting(_ setting: ToolCallSetting, _ value: Bool) -> Task<Void, Never> {
        let write = save(setting.rawValue, \.toolCallSettings[setting], value)
        let server = client.baseURL
        return Task {
            await write.value
            NotificationCenter.default.post(name: .talariaSessionsChanged, object: server,
                                            userInfo: [SessionsChange.userInfoKey: SessionsChange.changed(reason: setting.rawValue, sessionID: nil)])
        }
    }
    /// TAL-2341: off, the server names no call on Live Activities and push alerts.
    @discardableResult
    public func setLiveActivityCurrentTool(_ value: Bool) -> Task<Void, Never> {
        save("live_activity_current_tool", \.liveActivityCurrentTool, value)
    }
    /// TAL-2336: off, the server sends Live Activities and push alerts only each call's kind. Owner only.
    @discardableResult
    public func setActivityCallDetails(_ value: Bool) -> Task<Void, Never> {
        save("activity_call_details", \.activityCallDetails, value)
    }
    @discardableResult
    public func setQuotaThresholds(_ value: ProviderQuotaThresholds) -> Task<Void, Never> {
        save("provider_quota_thresholds", \.providerQuotaThresholds, value)
    }
    @discardableResult
    public func setMaxTokensText(_ text: String) -> Task<Void, Never>? {
        guard text.isEmpty || Int(text) != nil else {
            errorMessage = String(localized: "Enter a whole number or leave blank for no limit.")
            return nil
        }
        return save("max_tokens", \.maxTokens, text.isEmpty ? nil : Int(text))
    }

    /// TAL-3122: shows the source's new mode at once (optimistic update with rollback) and tells the session list, which
    /// regroups or hides the source's rows until its next list read after the write settles.
    @discardableResult
    public func setSidebarSourceDisplay(sourceID: String, mode: SidebarSourceDisplayMode) -> Task<Void, Never> {
        let title = settings?.sidebarSources?.first { $0.id == sourceID }?.label ?? sourceID
        let write = save("sidebar_source_display:\(sourceID)", ["sidebar_source_display": [sourceID: mode]]) { settings in
            guard let index = settings.sidebarSources?.firstIndex(where: { $0.id == sourceID }) else { return }
            settings.sidebarSources?[index].mode = mode
        }
        let server = client.baseURL
        let writeID = UUID()
        func announce(settled: Bool) {
            let change = SidebarSourceDisplayChange(
                sourceID: sourceID, mode: mode, title: title, settled: settled, writeID: writeID
            )
            NotificationCenter.default.post(name: .talariaSidebarSourceDisplayChanged, object: server,
                                            userInfo: [SidebarSourceDisplayChange.userInfoKey: change])
        }
        announce(settled: false)
        return Task {
            await write.value
            announce(settled: true)
        }
    }

    private func save<Value: Encodable & Sendable>(
        _ key: String, _ path: WritableKeyPath<SettingsResponse, Value>, _ value: Value
    ) -> Task<Void, Never> {
        save(key, [key: value]) { $0[keyPath: path] = value }
    }

    private func save<Body: Encodable & Sendable>(
        _ key: String, _ body: Body, apply: @escaping (inout SettingsResponse) -> Void
    ) -> Task<Void, Never> {
        let id = UUID()
        overrides[key] = (id, apply)
        generation += 1
        isLoading = false
        return enqueueWrite(id, snapshot: \.confirmedSettings) {
            try await self.client.send(endpoint: .settings, method: "POST", body: body)
        } reconcile: {
            try await self.client.settings()
        }
    }

    private func enqueueWrite<Snapshot>(
        _ id: UUID, snapshot: ReferenceWritableKeyPath<ServerSettingsStore, Snapshot>,
        write: @escaping () async throws -> Snapshot,
        reconcile: @escaping () async throws -> Snapshot
    ) -> Task<Void, Never> {
        errorMessage = nil
        pendingWrites += 1
        let previous = writeTask
        let task = Task {
            await previous?.value
            defer { pendingWrites -= 1 }
            do {
                self[keyPath: snapshot] = try await write()
                clearOverride(id)
                clearResolvedOverrides(for: snapshot)
            } catch {
                if APIError.isDefinitiveWriteFailure(error) {
                    clearOverride(id)
                } else {
                    // Never replay an unknown write. A read determines whether the choice was stored.
                    do {
                        self[keyPath: snapshot] = try await reconcile()
                        clearOverride(id)
                        clearResolvedOverrides(for: snapshot)
                    } catch { unresolved[id] = snapshot }
                }
                errorMessage = error.localizedDescription
            }
        }
        writeTask = task
        return task
    }

    private func clearOverride(_ id: UUID) {
        overrides = overrides.filter { $0.value.id != id }
        toolsetOverrides = toolsetOverrides.filter { $0.value.id != id }
        voiceOverrides = voiceOverrides.filter { $0.value.id != id }
        unresolved.removeValue(forKey: id)
    }

    private func clearResolvedOverrides(for snapshot: PartialKeyPath<ServerSettingsStore>) {
        for (id, source) in unresolved where source == snapshot { clearOverride(id) }
    }
}

/// TAL-2845: `GET /api/settings/overview`. Every field is optional, so a missing one shows no value.
public struct SettingsOverview: Decodable, Equatable, Sendable {
    public var defaultModelLabel: String?
    public var providersConfigured: Int?
    public var toolsEnabled: Int?
    public var showsTools: Bool?
    public var updatePending: Bool?
}
