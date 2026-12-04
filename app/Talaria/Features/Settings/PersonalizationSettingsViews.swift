import SwiftUI
import UIKit
import UserNotifications
import TalariaKit

struct NotificationSettingsServices: Sendable {
    let readAuthorization: @MainActor @Sendable () async -> UNAuthorizationStatus
    /// Registers this device's alert preferences with Talaria Relay, first asking iOS for a push token when the
    /// argument is true; a throw is the Push notifications row's Error.
    let refreshRelay: @MainActor @Sendable (_ registerForRemoteNotifications: Bool) async throws -> Void

    static let system = Self(
        readAuthorization: { await ResponseCompletionNotificationService.authorizationStatus() },
        refreshRelay: { registerForRemoteNotifications in
            if registerForRemoteNotifications { UIApplication.shared.registerForRemoteNotifications() }
            try await TalariaAggregateLiveActivityManager.shared.refresh()
        }
    )
}

struct AppearanceSettingsView: View {
    @Bindable var authManager: AuthManager

    @AppStorage(AppTheme.storageKey) private var appThemeRawValue = AppTheme.system.rawValue
    @AppStorage(HeaderLogoColor.storageKey) private var headerLogoColorHex = HeaderLogoColor.defaultHex
    @AppStorage(PrimaryActionTintSettings.isEnabledKey) private var tintsPrimaryActions = false
    @AppStorage(SessionIdentitySettings.displayNameKey) private var identityDisplayName = ""
    @AppStorage(SessionIdentitySettings.initialsKey) private var identityInitials = ""

    var body: some View {
        SettingsCategoryPage(category: .appearance) {
            SettingsSection(title: String(localized: "Appearance")) {
                SettingsPickerRow(
                    title: SettingsIndex.appearanceTheme.title,
                    systemImage: "circle.lefthalf.filled",
                    selection: $appThemeRawValue
                ) {
                    ForEach(AppTheme.allCases) { theme in
                        Text(theme.title).tag(theme.rawValue)
                    }
                }

                AccentColorSettings(
                    selectedHex: $headerLogoColorHex,
                    customColor: HeaderLogoColor.binding($headerLogoColorHex)
                )

                SettingsToggleRow(
                    title: SettingsIndex.appearanceTintNewChatSend.title,
                    systemImage: "paintbrush.pointed",
                    isOn: $tintsPrimaryActions
                )

                AppIconSettingsSection()

                IdentitySaveErrorNotice(authManager: authManager)
            }

        }
        .onChange(of: headerLogoColorHex) {
            guard let account = authManager.servers.first(where: { $0.id == authManager.activeServerID }) else { return }
            authManager.updateServerIdentity(
                account,
                displayName: identityDisplayName,
                initials: identityInitials,
                headerLogoColorHex: headerLogoColorHex
            )
        }
        .onDisappear { authManager.flushServerIdentityEdits() }
    }
}

struct NotificationsHapticsSettingsView: View {
    @Bindable var authManager: AuthManager
    var services: NotificationSettingsServices = .system

    @Environment(\.scenePhase) private var scenePhase
    @State private var permissionStatus: UNAuthorizationStatus?
    @State private var relayRegistrationFailed = false
    @AppStorage(AppHaptics.isEnabledKey) private var isHapticsEnabled = true
    @AppStorage(ResponseCompletionNotifications.isEnabledKey) private var responseCompletionEnabled = false
    @AppStorage(ApprovalNotifications.isEnabledKey) private var approvalEnabled = false
    @AppStorage(ProviderQuotaAlertSettings.isEnabledKey) private var providerQuotaEnabled = false
    @AppStorage(TalariaRelayNotifications.isEnabledKey) private var relayAlertsEnabled = false
    @AppStorage(TalariaRelayNotifications.backgroundAlertsEnabledKey) private var backgroundAlertsEnabled = false
    @AppStorage(ResponseCompletionNotifications.hasRequestedPermissionKey) private var hasRequestedPermission = false

    var body: some View {
        let registrationID = relayCredentials?.deviceRegistrationID
        let push = PushNotificationState(
            authorization: permissionStatus, registrationFailed: relayRegistrationFailed && registrationID != nil
        )
        let alertsUnavailable = push != .ready
        SettingsCategoryPage(category: .notificationsAndHaptics) {
            SettingsSection(content: {
                SettingsStatusRow(
                    title: SettingsIndex.notificationsPushNotifications.title, systemImage: "bell.and.waves.left.and.right",
                    status: push?.word ?? "", tone: push?.tone ?? .secondary,
                    action: push?.action.map { action in
                        SettingsStatusRow.Action(title: action.title, systemImage: action.systemImage) {
                            Task { await takeNextStep(push) }
                        }
                    }
                )
                RelayTestNotificationRow(
                    registrationID: registrationID, resolveCredentials: { relayCredentials },
                    isAuthorized: permissionStatus?.allowsSettingsToggleOn == true,
                    approvalInputAlertsEnabled: relayAlertsEnabled, completionAlertsEnabled: responseCompletionEnabled
                )
                .id(registrationID)
            }, header: { EmptyView() })

            SettingsSection(title: SettingsIndex.notificationsResponseCompleteAlerts.section, help: String(localized: """
                Alerts arrive while Talaria is in the background. With a server connected to Talaria Relay, they \
                also arrive when Talaria is closed, and sub-agent and update alerts turn on. These switches wait \
                until push notifications are ready.
                """)) {
                SettingsToggleRow(
                    title: SettingsIndex.notificationsResponseCompleteAlerts.title, systemImage: "bell",
                    isOn: alertBinding($responseCompletionEnabled)
                )
                .disabled(alertsUnavailable)

                SettingsToggleRow(
                    title: SettingsIndex.notificationsApprovalAndQuestionAlerts.title, systemImage: "checkmark.shield",
                    isOn: alertBinding(Binding(
                        get: { approvalEnabled || relayAlertsEnabled },
                        set: { approvalEnabled = $0; relayAlertsEnabled = $0 }
                    ))
                )
                .disabled(alertsUnavailable)

                SettingsToggleRow(
                    title: SettingsIndex.notificationsBackgroundAlerts.title, systemImage: "arrow.triangle.branch",
                    isOn: alertBinding($backgroundAlertsEnabled)
                )
                .disabled(alertsUnavailable || registrationID == nil || !responseCompletionEnabled)

                RelayRegistrationPreferenceToggle(
                    .updateAvailableAlerts, registrationID: registrationID, resolveCredentials: { relayCredentials }
                )
                .disabled(alertsUnavailable)
                .id(registrationID)
            }

            SettingsSection(title: SettingsIndex.notificationsHapticFeedback.section) {
                SettingsToggleRow(
                    title: SettingsIndex.notificationsHapticFeedback.title,
                    systemImage: "iphone.radiowaves.left.and.right",
                    isOn: $isHapticsEnabled
                )
                RelayRegistrationPreferenceToggle(
                    .sessionAlertSounds, registrationID: registrationID, resolveCredentials: { relayCredentials }
                )
                .id(registrationID)
            }

            SettingsSection(
                title: String(localized: "Provider quotas"),
                help: String(localized: "Time Sensitive applies to critical quota alerts only.")
            ) {
                SettingsToggleRow(
                    title: SettingsIndex.notificationsProviderQuotaAlerts.title, systemImage: "bell.badge",
                    isOn: Binding(get: { providerQuotaEnabled }, set: { enabled in
                        providerQuotaEnabled = enabled
                        UserDefaults.standard.removeObject(forKey: ProviderQuotaAlertSettings.stateKey)
                    })
                )
                .disabled(alertsUnavailable)
                ProviderQuotaAlertLevelToggles()
            }
        }
        .task(id: scenePhase) {
            guard permissionStatus == nil || scenePhase == .active else { return }
            let isFirstRead = permissionStatus == nil
            let status = await services.readAuthorization()
            guard !Task.isCancelled else { return }
            applyAuthorization(status)
            // Opening the page confirms the Relay registration, so a refused one shows as Error with Retry.
            if isFirstRead, status.allowsSettingsToggleOn, relayCredentials != nil {
                await registerWithRelay(registerForRemoteNotifications: false)
            }
        }
    }

    private var relayCredentials: TalariaRelayCredentials? {
        for account in authManager.servers {
            if let server = URL(string: account.urlString),
               let credentials = TalariaRelayConfigurationStore.operationalCredentials(for: server) {
                return credentials
            }
        }
        return nil
    }

    /// Writes the alert preference at once, then registers it with Relay; a refused registration shows as Error.
    private func alertBinding(_ preference: Binding<Bool>) -> Binding<Bool> {
        Binding(get: { preference.wrappedValue }, set: { enabled in
            preference.wrappedValue = enabled
            Task { await registerWithRelay(registerForRemoteNotifications: enabled) }
        })
    }

    @MainActor
    private func registerWithRelay(registerForRemoteNotifications: Bool) async {
        do {
            try await services.refreshRelay(registerForRemoteNotifications)
            relayRegistrationFailed = false
        } catch is CancellationError {
        } catch {
            relayRegistrationFailed = true
        }
    }

    @MainActor
    private func takeNextStep(_ state: PushNotificationState?) async {
        switch state {
        case .off:
            hasRequestedPermission = true
            _ = await ResponseCompletionNotificationService.requestAuthorization()
            applyAuthorization(await services.readAuthorization())
        case .denied:
            if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                await UIApplication.shared.open(url)
            }
        case .failed:
            await registerWithRelay(registerForRemoteNotifications: true)
        case .ready, nil:
            break
        }
    }

    private func applyAuthorization(_ status: UNAuthorizationStatus) {
        permissionStatus = status
        if status.disableUnavailableAlerts(
            completion: $responseCompletionEnabled, relay: $relayAlertsEnabled,
            local: [$approvalEnabled, $providerQuotaEnabled]
        ) {
            Task { await registerWithRelay(registerForRemoteNotifications: false) }
        }
    }
}

/// The Push notifications row: iOS permission and this page's last Relay registration, with the one step left.
enum PushNotificationState: Equatable {
    case ready, off, denied, failed

    init?(authorization: UNAuthorizationStatus?, registrationFailed: Bool) {
        switch authorization {
        case nil: return nil
        case .notDetermined: self = .off
        case .authorized, .provisional, .ephemeral: self = registrationFailed ? .failed : .ready
        default: self = .denied
        }
    }

    var word: String {
        switch self {
        case .ready: String(localized: "Ready")
        case .off, .denied: String(localized: "Off")
        case .failed: String(localized: "Error")
        }
    }

    var tone: Color {
        switch self {
        case .ready: .green
        case .off, .denied: .orange
        case .failed: .red
        }
    }

    var action: (title: String, systemImage: String)? {
        switch self {
        case .ready: nil
        case .off: (String(localized: "Allow notifications"), "bell")
        case .denied: (String(localized: "Open iOS Settings"), "gear")
        case .failed: (String(localized: "Retry"), "arrow.clockwise")
        }
    }
}

/// Per-level quota alert controls; each is unavailable while the master quota switch or its parent level is off.
private struct ProviderQuotaAlertLevelToggles: View {
    @AppStorage(ProviderQuotaAlertSettings.isEnabledKey) private var isEnabled = false
    @AppStorage(ProviderQuotaAlertSettings.warningEnabledKey)
    private var warning = ProviderQuotaAlertSettings.defaultWarningEnabled
    @AppStorage(ProviderQuotaAlertSettings.criticalEnabledKey)
    private var critical = ProviderQuotaAlertSettings.defaultCriticalEnabled
    @AppStorage(ProviderQuotaAlertSettings.criticalTimeSensitiveKey)
    private var timeSensitive = ProviderQuotaAlertSettings.defaultCriticalTimeSensitive

    var body: some View {
        SettingsToggleRow(
            title: SettingsIndex.notificationsWarningAlerts.title,
            systemImage: "exclamationmark.triangle",
            isOn: $warning
        )
        .disabled(!isEnabled)

        SettingsToggleRow(
            title: SettingsIndex.notificationsCriticalAlerts.title,
            systemImage: "exclamationmark.octagon",
            isOn: $critical
        )
        .disabled(!isEnabled)

        SettingsToggleRow(
            title: SettingsIndex.notificationsTimeSensitive.title,
            systemImage: "clock.badge.exclamationmark",
            isOn: $timeSensitive
        )
        .disabled(!isEnabled || !critical)

    }
}

extension UNAuthorizationStatus {
    var allowsSettingsToggleOn: Bool {
        switch self {
        case .authorized, .provisional, .ephemeral:
            true
        case .notDetermined, .denied:
            false
        @unknown default:
            false
        }
    }

    @MainActor
    func disableUnavailableAlerts(
        completion: Binding<Bool>, relay: Binding<Bool>, local: [Binding<Bool>]
    ) -> Bool {
        guard !allowsSettingsToggleOn else { return false }
        let relayRegistrationChanged = completion.wrappedValue || relay.wrappedValue
        for preference in [completion, relay] + local where preference.wrappedValue {
            preference.wrappedValue = false
        }
        return relayRegistrationChanged
    }
}
