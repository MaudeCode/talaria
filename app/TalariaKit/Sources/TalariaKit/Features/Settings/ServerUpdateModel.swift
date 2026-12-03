import Foundation
import Observation

/// Owns the System page's update action and the server snapshot it displays.
@MainActor
@Observable
public final class ServerUpdateModel {
    public enum Status: Equatable {
        case unknown
        case connected(version: String)
        case unavailable

        public var version: String? {
            guard case let .connected(version) = self else { return nil }
            return version
        }
    }

    public enum ApplyPhase: Equatable {
        case idle
        case applying
        case blocked(message: String, confirmation: UpdatesApplyResponse.InterruptConfirmation? = nil)
        case agentConfirmation(UpdatesApplyResponse.AgentConfirmation, message: String)
        case failed(Failure)
    }

    public enum Failure: Equatable {
        case couldNotStart
        case server(message: String)
    }

    public private(set) var status: Status = .unknown
    public private(set) var agentVersion: String?
    public private(set) var isLoading = false
    public private(set) var updateTargets: UpdatesCheckResponse?
    public private(set) var applyPhase: ApplyPhase = .idle
    public private(set) var lastTarget: UpdateTarget?
    /// The version the last apply asked for, so only the control that started it shows its busy state (TAL-2836).
    public private(set) var lastVersion: String?
    public private(set) var isCheckingForUpdates = false
    public private(set) var forcedCheckOutcome: UpdatesCheckResponse.ForcedCheckOutcome?
    @ObservationIgnored private var loadGeneration = 0
    @ObservationIgnored private var confirmationGeneration = 0
    /// What a confirmation resends from the request the server refused, besides its own token.
    private struct ConfirmedRequest {
        var version: String?
        var confirmedAgentRevision: String?
        var confirmedWebVersion: String?
    }

    @ObservationIgnored private var offeredConfirmation: (profileSwitch: Int, request: ConfirmedRequest, notificationID: String?)?
    @ObservationIgnored private let client: APIClient
    public init(client: APIClient) {
        self.client = client
    }

    public var isApplying: Bool {
        applyPhase == .applying
    }

    public func load(
        settingsStore: ServerSettingsStore? = nil, postUpdate: Bool = false, onAPIError: (Error) -> Void = { _ in }
    ) async {
        loadGeneration += 1
        let generation = loadGeneration
        isLoading = true
        defer { if generation == loadGeneration { isLoading = false } }

        let settings: SettingsResponse?
        do {
            if let settingsStore, postUpdate {
                settings = await settingsStore.reloadSettings()
            } else if let settingsStore {
                await settingsStore.loadIfNeeded()
                settings = settingsStore.settings
            } else {
                settings = try await client.settings()
            }
        } catch {
            guard generation == loadGeneration, !APIError.isCancellation(error) else { return }
            onAPIError(error)
            settings = nil
        }
        guard generation == loadGeneration, !Task.isCancelled else { return }
        status = Self.status(for: settings)
        agentVersion = settings?.agentVersion
        isLoading = false

        let targets = try? await client.updatesCheck()
        guard generation == loadGeneration, !Task.isCancelled else { return }
        updateTargets = targets
    }

    public func checkForUpdates(onAPIError: (Error) -> Void) async -> Bool {
        guard !isCheckingForUpdates, !isApplying else { return false }
        isCheckingForUpdates = true
        defer { isCheckingForUpdates = false }
        do {
            let response = try await client.updatesCheckForced()
            updateTargets = response
            forcedCheckOutcome = response.forcedCheckOutcome
        } catch {
            onAPIError(error)
            forcedCheckOutcome = .error
        }
        return true
    }

    /// Consent belongs to this visit to System settings, even if the blocked reply is still in flight.
    public func discardConfirmation() {
        confirmationGeneration += 1
        offeredConfirmation = nil
        if case let .blocked(message, .some) = applyPhase {
            applyPhase = .blocked(message: message)
        } else if case .agentConfirmation = applyPhase {
            applyPhase = .idle
        }
    }

    /// Declining an Agent or Web version consent withdraws the notice the server posted while it waits (TAL-2836).
    public func declineConfirmation(onAPIError: (Error) -> Void = { _ in }) async {
        let notificationID = offeredConfirmation?.notificationID
        discardConfirmation()
        guard let notificationID else { return }
        do {
            _ = try await client.cancelUpdateNotification(id: notificationID)
        } catch {
            onAPIError(error)
        }
    }

    public func apply(
        target: UpdateTarget = .webui,
        version: String? = nil,
        interrupting confirmation: UpdatesApplyResponse.InterruptConfirmation? = nil,
        confirming agentConfirmation: UpdatesApplyResponse.AgentConfirmation? = nil,
        notifications: UpdateNotificationCenterViewModel,
        onAPIError: (Error) -> Void = { _ in }
    ) async {
        guard !isCheckingForUpdates, !isApplying, !notifications.isFollowingUpdate else { return }
        let profileSwitch = ActiveServerProfile.switchCount(for: client.baseURL)
        if let confirmation {
            guard target == .webui, case let .blocked(_, offered) = applyPhase, offered == confirmation else { return }
            guard offeredConfirmation?.profileSwitch == profileSwitch else {
                discardConfirmation()
                return
            }
        }
        if let agentConfirmation {
            guard target == agentConfirmation.target, case let .agentConfirmation(offered, _) = applyPhase,
                  offered == agentConfirmation else { return }
            guard offeredConfirmation?.profileSwitch == profileSwitch else { discardConfirmation(); return }
        }
        var request = confirmation == nil && agentConfirmation == nil ? ConfirmedRequest() : offeredConfirmation?.request ?? ConfirmedRequest()
        if let version { request.version = version }
        var refreshToken: String?
        switch agentConfirmation {
        case let .revision(revision): request.confirmedAgentRevision = revision
        case let .refresh(token, _, _): refreshToken = token
        case let .webVersion(webVersion): request.confirmedWebVersion = webVersion
        case nil: break
        }
        let generation = confirmationGeneration
        offeredConfirmation = nil
        loadGeneration += 1
        isLoading = false
        lastTarget = target
        lastVersion = request.version
        applyPhase = .applying
        let tabID = notifications.beginUpdate()

        let response: UpdatesApplyResponse
        do {
            response = try await client.applyUpdate(
                target: target.rawValue, version: request.version, interruptToken: confirmation?.token, tabID: tabID,
                confirmedAgentRevision: request.confirmedAgentRevision, agentRefreshToken: refreshToken,
                confirmedWebVersion: request.confirmedWebVersion
            )
        } catch {
            guard profileSwitch == ActiveServerProfile.switchCount(for: client.baseURL) else {
                notifications.stopTracking(tabID: tabID)
                applyPhase = .idle
                return
            }
            if APIError.isDefinitiveWriteFailure(error) {
                notifications.stopTracking(tabID: tabID)
                onAPIError(error)
                applyPhase = .failed(.couldNotStart)
            } else {
                applyPhase = .idle
                await notifications.followUpdate(tabID: tabID, notificationID: nil)
            }
            return
        }

        guard profileSwitch == ActiveServerProfile.switchCount(for: client.baseURL) else {
            notifications.stopTracking(tabID: tabID)
            applyPhase = .idle
            return
        }
        if response.outcome == .applying || (response.outcome == .failed && response.notificationId != nil) {
            applyPhase = .idle
            await notifications.followUpdate(tabID: tabID, notificationID: response.notificationId)
            return
        }
        notifications.stopTracking(tabID: tabID)
        switch response.outcome {
        case .applying:
            break
        case .needsAgentConfirmation:
            if generation == confirmationGeneration, let offered = response.agentConfirmation {
                offeredConfirmation = (profileSwitch, request, response.notificationId)
                applyPhase = .agentConfirmation(offered, message: response.displayMessage(default: ""))
            } else {
                applyPhase = .idle
            }
        case .restartBlocked:
            let message = response.displayMessage(default: "")
            if generation == confirmationGeneration,
               profileSwitch == ActiveServerProfile.switchCount(for: client.baseURL),
               let offered = response.interruptConfirmation, offered.token != confirmation?.token {
                offeredConfirmation = (profileSwitch, request, nil)
                applyPhase = .blocked(message: message, confirmation: offered)
            } else {
                applyPhase = .blocked(message: message)
            }
        case .failed:
            applyPhase = .failed(.server(message: response.displayMessage(default: "")))
        }
    }

    private static func status(for settings: SettingsResponse?) -> Status {
        guard let settings else { return .unavailable }
        return settings.webuiVersion.map { .connected(version: $0) } ?? .unknown
    }
}
