import Foundation

extension APIClient {
    static let reasoningScopeUnsupportedErrorDomain = "Talaria.Reasoning"
    public func logs(file: String, tail: Int) async throws -> LogsResponse {
        try await send(endpoint: .logs(file: file, tail: tail), method: "GET")
    }

    public func models() async throws -> ModelsResponse {
        try await send(endpoint: .models, method: "GET")
    }

    public func settingsModelPicker(search: String, provider: String, favorites: Bool, showHidden: Bool, live: Bool) async throws -> ModelsResponse {
        try await send(endpoint: .settingsModelPicker(search: search, provider: provider, favorites: favorites, showHidden: showHidden, live: live), method: "GET")
    }

    public func setModelFavorite(_ model: ModelPreference, favorite: Bool, profile: String) async throws -> ModelPreferenceWriteResponse {
        try await send(endpoint: .modelFavorite, method: "POST", body: ModelPreferenceRequest(providerId: model.providerID, model: model.model, profile: profile, favorite: favorite, hidden: nil))
    }

    public func setModelHidden(_ model: ModelPreference, hidden: Bool, profile: String) async throws -> ModelPreferenceWriteResponse {
        try await send(endpoint: .modelHidden, method: "POST", body: ModelPreferenceRequest(providerId: model.providerID, model: model.model, profile: profile, favorite: nil, hidden: hidden))
    }

    public func importModelFavorites(_ favorites: [ModelPreference], profile: String) async throws -> ModelPreferenceWriteResponse {
        try await send(endpoint: .importModelFavorites, method: "POST", body: ModelFavoritesImportRequest(favorites: favorites, profile: profile))
    }

    public func models(caching cache: ResponseCache.Entry?) async throws -> ModelsResponse {
        try await send(endpoint: .models, caching: cache)
    }

    /// Live (uncached) model list for the active provider. The server resolves
    /// the provider itself when no `provider` param is sent and echoes it back,
    /// so callers can match the result against the cached catalog's groups.
    public func modelsLive() async throws -> ModelsLiveResponse {
        try await send(endpoint: .modelsLive, method: "GET")
    }

    public func commands() async throws -> CommandsResponse {
        try await send(endpoint: .commands, method: "GET")
    }

    public func commands(caching cache: ResponseCache.Entry?) async throws -> CommandsResponse {
        try await send(endpoint: .commands, caching: cache)
    }

    /// Runs a catalog command marked `exec` on the server, for the open chat when there is one (TAL-561).
    public func execCommand(_ command: String, sessionID: String?) async throws -> CommandExecResponse {
        try await send(
            endpoint: .commandsExec,
            method: "POST",
            body: CommandExecRequest(command: command, sessionId: sessionID),
            timeout: Self.commandExecTimeout
        )
    }

    /// The server gives a command up to 120s; wait past that so a slow command never fails here while it still runs.
    private static let commandExecTimeout: TimeInterval = 150

    /// Saves the default model. Pass `provider` whenever the row names its
    /// provider (`provider_id` from the catalog group): Core persists
    /// `{model, provider}` atomically and resolves slash-qualified ids like
    /// `anthropic/...` through the named provider's route. Without it such an
    /// id can be persisted through the wrong provider.
    public func saveDefaultModel(model: String, provider: String? = nil) async throws -> DefaultModelResponse {
        try await send(
            endpoint: .defaultModel,
            method: "POST",
            body: DefaultModelRequest(model: model, provider: provider)
        )
    }

    /// The active profile's auxiliary task slots (`GET /api/model/auxiliary`, TAL-388).
    public func auxiliaryModels() async throws -> AuxiliaryModelsResponse {
        try await send(endpoint: .auxiliaryModels, method: "GET")
    }

    public func fallbackCheck() async throws -> FallbackCheckResponse {
        do {
            return try await send(endpoint: .fallbackCheck, method: "GET")
        } catch APIError.http(statusCode: 404, _) {
            return .unsupported
        }
    }

    /// Saves one auxiliary task slot (`__reset__` returns every slot to Auto).
    /// `model` is a catalog entry id or a typed id and `provider` the entry's
    /// group `provider_id`; the server splits `@provider:` ids itself. Auto is
    /// provider `auto` with an empty model. Answers the refreshed slots.
    public func setAuxiliaryModel(task: String, model: String? = nil, provider: String? = nil, reasoningEffort: String? = nil, writesReasoning: Bool = false) async throws -> AuxiliaryModelSetResponse {
        try await send(
            endpoint: .setModel,
            method: "POST",
            body: AuxiliaryModelSetRequest(scope: "auxiliary", task: task, model: model, provider: provider, reasoningEffort: reasoningEffort, writesReasoning: writesReasoning)
        )
    }

    /// Reasoning status for a specific model/provider (`GET /api/reasoning`).
    /// Passing the session's current model + provider makes `effort_options`
    /// model-accurate (mirrors the upstream WebUI composer chip, issue #18);
    /// with no params the server resolves the config default model instead.
    /// `auxiliaryTask` previews that slot's proposed route without a write; do not combine it with `sessionID`.
    public func reasoning(model: String? = nil, provider: String? = nil, sessionID: String? = nil, auxiliaryTask: String? = nil) async throws -> ReasoningStatusResponse {
        try await send(endpoint: .reasoning(model: model, provider: provider, sessionID: sessionID, auxiliaryTask: auxiliaryTask), method: "GET")
    }

    /// Chat changes carry their session; nil is reserved for explicit profile settings.
    public func saveReasoningEffort(_ effort: String, sessionID: String?) async throws -> ReasoningStatusResponse {
        if sessionID != nil {
            let status = try await reasoning()
            guard status.supportsSessionScope == true else {
                throw NSError(domain: Self.reasoningScopeUnsupportedErrorDomain, code: 1, userInfo: [
                    NSLocalizedDescriptionKey: String(localized: "Update the server to change reasoning safely for a conversation.")
                ])
            }
        }
        return try await send(
            endpoint: .reasoning(),
            method: "POST",
            body: ReasoningEffortRequest(effort: effort, sessionId: sessionID)
        )
    }

    public func saveReasoningDisplay(_ display: String) async throws -> ReasoningStatusResponse {
        try await send(
            endpoint: .reasoning(),
            method: "POST",
            body: ReasoningDisplayRequest(display: display)
        )
    }

    public func personalities() async throws -> PersonalitiesResponse {
        try await send(endpoint: .personalities, method: "GET")
    }

    public func setPersonality(sessionID: String, name: String) async throws -> PersonalitySetResponse {
        try await send(
            endpoint: .setPersonality,
            method: "POST",
            body: PersonalitySetRequest(sessionId: sessionID, name: name)
        )
    }

    public func profiles() async throws -> ProfilesResponse {
        try await profiles(caching: nil)
    }

    public func profiles(caching cache: ResponseCache.Entry?) async throws -> ProfilesResponse {
        let switchCount = ActiveServerProfile.switchCount(for: baseURL)
        let response: ProfilesResponse = try await send(endpoint: .profiles, caching: cache)
        ActiveServerProfile.record(response.effectiveDefaultProfileName, for: baseURL, ifNoSwitchSince: switchCount)
        return response
    }

    /// The profiles route supplies a path relative to the server's base, including any proxy prefix.
    func profileAvatarData(from path: String) async throws -> Data? {
        guard let url = appRelativeURL(path) else { return nil }
        return try await downloadData(from: url, using: session, mapsUnauthorized: true)
    }

    func appRelativeURL(_ path: String) -> URL? {
        let base = baseURL.appendingPathComponent("", isDirectory: true)
        guard let url = URL(string: path, relativeTo: base)?.absoluteURL,
              Self.isSameOrigin(url, as: baseURL) else { return nil }
        return url
    }

    public func switchProfile(name: String) async throws -> ProfileSwitchResponse {
        let response: ProfileSwitchResponse = try await send(
            endpoint: .switchProfile,
            method: "POST",
            body: ProfileSwitchRequest(name: name)
        )
        if response.error == nil {
            ActiveServerProfile.record(
                ProfilesResponse(profiles: nil, active: response.active).effectiveDefaultProfileName ?? name,
                for: baseURL
            )
            try persistCookies()
            try forgetProfileOwner()
            if quotaSnapshotStore.clear() {
                ProviderQuotaWidgetSnapshotStore.reloadTimelines()
            }
        }
        return response
    }

    /// Creates a new profile (`POST /api/profile/create`), mirroring the webui's
    /// create form payload: `clone_config` is always sent, everything else only
    /// when provided (`clone_from` is intentionally omitted — the server clones
    /// from the active profile). Rejected with 403 in single-profile mode.
    public func createProfile(
        name: String,
        cloneConfig: Bool = false,
        defaultModel: String? = nil,
        modelProvider: String? = nil,
        baseUrl: String? = nil,
        apiKey: String? = nil,
        inheritCredentials: Bool = false
    ) async throws -> ProfileMutationResponse {
        try await send(
            endpoint: .createProfile,
            method: "POST",
            body: ProfileCreateRequest(
                name: name,
                cloneConfig: cloneConfig,
                defaultModel: defaultModel,
                modelProvider: modelProvider,
                baseUrl: baseUrl,
                apiKey: apiKey,
                inheritCredentials: inheritCredentials ? true : nil
            )
        )
    }

    public func updateProfile(name: String, displayName: String?, description: String) async throws -> ProfileMutationResponse {
        try await send(endpoint: .updateProfile, method: "POST",
                       body: ProfileUpdateRequest(name: name, displayName: displayName, description: description))
    }

    public func deleteProfile(name: String) async throws -> ProfileMutationResponse {
        try await send(endpoint: .deleteProfile, method: "POST", body: ProfileSwitchRequest(name: name))
    }

    public func providers() async throws -> ProvidersResponse {
        try await send(endpoint: .providers, method: "GET")
    }

    public func providerQuotas(sourceID: String? = nil, refresh: Bool = false) async throws -> ProviderQuotasResponse {
        try await send(
            endpoint: .providerQuotas(sourceID: sourceID, refresh: refresh),
            method: "GET"
        )
    }

    public func settings() async throws -> SettingsResponse {
        try await send(endpoint: .settings, method: "GET")
    }

    /// TAL-2845: the Settings root rows' state. Nil means an older server lacks the overview.
    public func settingsOverview() async throws -> SettingsOverview? {
        do {
            return try await send(endpoint: .settingsOverview, method: "GET")
        } catch APIError.http(404, _) {
            return nil
        }
    }

    public func updatesCheck() async throws -> UpdatesCheckResponse {
        try await send(endpoint: .updatesCheck, method: "GET")
    }

    public func agentBackupStatus() async throws -> AgentBackupStatus {
        try await send(endpoint: .agentBackup, method: "GET")
    }

    public func createAgentBackup() async throws -> AgentBackupStatus {
        try await send(endpoint: .agentBackup, method: "POST", body: ["scope": "agent_home"])
    }

    public func discardAgentBackup(id: String) async throws -> AgentBackupStatus {
        try await send(endpoint: .discardAgentBackup(id: id), method: "DELETE")
    }

    public func downloadAgentBackup(_ job: AgentBackupJob) async throws -> URL {
        let downloadPath = Endpoint.agentBackup.url(relativeTo: baseURL).appending(path: "download").path
        guard job.knownState == .ready, let path = job.downloadUrl,
              let url = appRelativeURL(path), url.path == downloadPath else {
            throw APIError.invalidServerURL
        }
        let filename = job.fileName.flatMap(SessionExportFile.sanitizedFilename)
        let archiveName = filename?.lowercased().hasSuffix(".zip") == true ? filename : nil
        return try await downloadPrivateZIP(from: url, filename: archiveName ?? "agent-home.zip")
    }

    public func agentRestoreStatus() async throws -> AgentRestoreStatus {
        try await send(endpoint: .agentRestore, method: "GET")
    }

    public func stageAgentRestore(archive: URL) async throws -> AgentRestoreStatus {
        guard archive.isFileURL else { throw APIError.invalidServerURL }
        let didAccess = archive.startAccessingSecurityScopedResource()
        defer { if didAccess { archive.stopAccessingSecurityScopedResource() } }
        let (data, _) = try await sendDataReturningResponse(
            endpoint: .stageAgentRestore(filename: archive.lastPathComponent),
            method: "POST", encodedBody: nil, contentType: "application/zip", bodyFile: archive
        )
        return try decode(AgentRestoreStatus.self, from: data)
    }

    public func confirmAgentRestore(id: String) async throws -> AgentRestoreStatus {
        try await send(endpoint: .agentRestore, method: "POST", body: AgentRestoreConfirmation(id: id))
    }

    public func downloadAgentRestoreRecovery(_ job: AgentRestoreJob) async throws -> URL {
        let recoveryPath = Endpoint.agentRestoreRecovery.url(relativeTo: baseURL).path
        guard let path = job.recoveryUrl, let url = appRelativeURL(path), url.path == recoveryPath,
              URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems == [URLQueryItem(name: "id", value: job.id)] else {
            throw APIError.invalidServerURL
        }
        return try await downloadPrivateZIP(from: url, filename: "hermes-pre-restore-backup.zip")
    }

    /// Forces a *live* update check: `POST /api/updates/check` with `{ "force": true }`.
    /// Upstream runs a real `git fetch` for this path (`check_for_updates(force=True)`),
    /// whereas the plain GET only returns the cached status. Same response shape, so
    /// `UpdatesCheckResponse` is reused. Used by the manual "Check for updates" button (#308).
    public func updatesCheckForced() async throws -> UpdatesCheckResponse {
        try await send(
            endpoint: .updatesCheck,
            method: "POST",
            body: UpdatesCheckForceRequest(force: true)
        )
    }

    /// Starts or rejoins an update. The tab ID lets reads recover an apply whose response was lost during a restart.
    public func applyUpdate(
        target: String = "webui", version: String? = nil, interruptToken: String? = nil, tabID: String? = nil,
        confirmedAgentRevision: String? = nil, agentRefreshToken: String? = nil, confirmedWebVersion: String? = nil
    ) async throws -> UpdatesApplyResponse {
        try await send(
            endpoint: .updatesApply,
            method: "POST",
            body: UpdateTargetRequest(target: target, version: version, interruptToken: interruptToken, tabId: tabID,
                                      confirmedAgentRevision: confirmedAgentRevision, agentRefreshToken: agentRefreshToken,
                                      confirmedWebVersion: confirmedWebVersion)
        )
    }

    /// "Summarize with AI" (TAL-759): the server summarizes its own last check of `target`, so only the target is sent.
    public func updatesSummary(target: UpdateTarget) async throws -> UpdatesSummaryResponse {
        try await send(
            endpoint: .updatesSummary,
            method: "POST",
            body: UpdateTargetRequest(target: target.rawValue)
        )
    }

    public func updateNotifications(tabID: String? = nil, cronCompletions: Bool = false) async throws -> UpdateNotificationsResponse {
        try await send(endpoint: .updateNotifications(tabID: tabID, cronCompletions: cronCompletions), method: "GET")
    }

    public func clearUpdateNotifications(cronCompletions: Bool = false) async throws -> UpdateNotificationsResponse {
        try await send(endpoint: .updateNotificationsClear, method: "POST", body: UpdateNotificationsClearRequest(
            clear: true, cronCompletions: cronCompletions ? "1" : nil
        ))
    }

    public func readUpdateNotification(id: String) async throws -> UpdateNotificationRecord {
        try await send(endpoint: .updateNotificationRead(id: id), method: "POST", body: UpdateNotificationReadRequest(read: true))
    }

    public func dismissUpdateNotification(id: String) async throws -> UpdateNotificationDismissResponse {
        try await send(endpoint: .updateNotificationDismiss(id: id), method: "POST", body: UpdateNotificationDismissRequest(dismiss: true))
    }

    /// Withdraws an update that waits for a consent the user declined.
    public func cancelUpdateNotification(id: String) async throws -> UpdateNotificationRecord {
        try await send(endpoint: .updateNotificationCancel(id: id), method: "POST", body: UpdateNotificationCancelRequest(cancel: true))
    }

    public func performUpdateNotificationAction(id: String, actionID: String) async throws -> UpdateNotificationRecord {
        try await send(endpoint: .updateNotificationAction(id: id, actionID: actionID), method: "POST", body: UpdateNotificationActionRequest(perform: true))
    }

    public func insights(days: Int, start: String? = nil, end: String? = nil) async throws -> InsightsResponse {
        try await send(endpoint: .insights(days: days, start: start, end: end), method: "GET")
    }
}

private struct AgentRestoreConfirmation: Encodable {
    let id: String
    let confirmed = true
}

private struct AuxiliaryModelSetRequest: Encodable {
    let scope: String
    let task: String
    let model: String?
    let provider: String?
    let reasoningEffort: String?
    let writesReasoning: Bool

    private enum CodingKeys: String, CodingKey { case scope, task, model, provider, reasoningEffort }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(scope, forKey: .scope)
        try container.encode(task, forKey: .task)
        try container.encodeIfPresent(model, forKey: .model)
        try container.encodeIfPresent(provider, forKey: .provider)
        // Null clears a saved effort; omission asks the server to reconcile a changed route.
        if writesReasoning { try container.encode(reasoningEffort, forKey: .reasoningEffort) }
    }
}

private struct DefaultModelRequest: Encodable {
    let model: String
    /// The catalog row's provider, so the server persists `{model, provider}`
    /// atomically and resolves slash-qualified ids through the right route.
    /// Surface split, verified in source: the compatibility pin
    /// (`f1d399b4`, `routes.py:4475`) reads only `body.get("model")` and
    /// silently ignores the extra key; `set_hermes_default_model` accepts
    /// `provider` from upstream HEAD `a00b02f` (`api/config.py:4780`).
    /// Optional so a providerless custom-model save still sends the bare
    /// `{model}` body; synthesized Encodable omits nil keys.
    let provider: String?
}

private struct CommandExecRequest: Encodable {
    let command: String
    let sessionId: String?
}

private struct ReasoningEffortRequest: Encodable {
    let effort: String
    let sessionId: String?
}

private struct UpdateNotificationReadRequest: Encodable { let read: Bool }
private struct UpdateNotificationsClearRequest: Encodable {
    let clear: Bool
    let cronCompletions: String?
}
private struct UpdateNotificationDismissRequest: Encodable { let dismiss: Bool }
private struct UpdateNotificationCancelRequest: Encodable { let cancel: Bool }
private struct UpdateNotificationActionRequest: Encodable { let perform: Bool }

private struct ReasoningDisplayRequest: Encodable {
    let display: String
}

private struct PersonalitySetRequest: Encodable {
    let sessionId: String
    let name: String
}

private struct ProfileSwitchRequest: Encodable {
    let name: String
}

private struct ProfileCreateRequest: Encodable {
    let name: String
    let cloneConfig: Bool
    let defaultModel: String?
    let modelProvider: String?
    let baseUrl: String?
    let apiKey: String?
    let inheritCredentials: Bool?
}

private struct UpdateTargetRequest: Encodable {
    let target: String
    var version: String?
    var interruptToken: String?
    var tabId: String?
    var confirmedAgentRevision: String?
    var agentRefreshToken: String?
    var confirmedWebVersion: String?
}

private struct UpdatesCheckForceRequest: Encodable {
    let force: Bool
}

private struct ProfileUpdateRequest: Encodable {
    let name: String
    let displayName: String?
    let description: String
}

private struct ModelPreferenceRequest: Encodable {
    let providerId: String
    let model: String
    let profile: String
    let favorite: Bool?
    let hidden: Bool?
}

private struct ModelFavoritesImportRequest: Encodable {
    let favorites: [ModelPreference]
    let profile: String
}
