import SwiftUI
import TalariaKit
import UniformTypeIdentifiers

struct ServerUpdateSettingsSection: View {
    @Environment(\.settingsScrollAnchor) private var scrollAnchor
    @Environment(ServerSettingsStore.self) private var settingsStore: ServerSettingsStore?
    @Environment(UpdateNotificationCenterViewModel.self) private var sharedNotifications: UpdateNotificationCenterViewModel?
    @Bindable var authManager: AuthManager
    let server: URL
    var feedback: FeedbackComposer?
    @AppStorage(SectionVisibilitySettings.chatScreenKey) private var showsScreen = true
    @AppStorage(SectionVisibilitySettings.feedbackOnScreenshotKey)
    private var feedbackOnScreenshot = SectionVisibilitySettings.defaultFeedbackOnScreenshot

    @State private var model: ServerUpdateModel
    @State private var localNotifications: UpdateNotificationCenterViewModel
    @State private var agentConfirmation: UpdatesApplyResponse.AgentConfirmation?
    @State private var agentConfirmationMessage = ""
    @State private var interruptConfirmation: UpdatesApplyResponse.InterruptConfirmation?
    @State private var isPresentingForcedCheckResult = false
    @State private var backup = AgentBackupSettings()
    @State private var backupConfirmation: AgentBackupStatus?
    @State private var restore = AgentRestoreSettings()
    @State private var restoreConfirmation: AgentRestoreStatus?
    @State private var showsRestoreImporter = false
    @State private var isReplacingRecoveryBackup = false
    @State private var archiveDownload = AgentArchiveDownload()

    init(authManager: AuthManager, server: URL, feedback: FeedbackComposer? = nil) {
        self.authManager = authManager
        self.server = server
        self.feedback = feedback
        let client = APIClient(baseURL: server)
        _model = State(initialValue: ServerUpdateModel(client: client))
        _localNotifications = State(initialValue: UpdateNotificationCenterViewModel(server: server, client: client))
    }

    // Give the page and the update alerts separate expressions to keep Swift's type checking within the build budget.
    private var systemPage: some View {
        @Bindable var archiveDownload = archiveDownload
        return SettingsCategoryPage(category: .system) {
            SettingsSection {
                componentRow(.webui, version: model.status.version, info: webInfo, canApply: webUpdateAvailable) {
                    compatibleWebInstall
                }
                if model.updateTargets?.agent != nil || model.agentVersion != nil {
                    componentRow(.agent, version: model.agentVersion ?? model.updateTargets?.agent?.currentVersion,
                                 info: model.updateTargets?.agent, canApply: model.updateTargets?.agent?.canApply == true) {
                        EmptyView()
                    }
                } else if scrollAnchor == .setting(.systemHermesAgent) {
                    SettingsInfoRow(title: SettingsIndex.systemHermesAgent.title, value: String(localized: "Not available on this server"))
                }
            } header: {
                SystemVersionsHeader(connection: connectionLabel, tone: connectionTone,
                                     checkedAt: model.updateTargets?.checkedAt.map(Date.init(timeIntervalSince1970:)),
                                     isChecking: model.isCheckingForUpdates,
                                     isCheckDisabled: model.isApplying || notifications.isFollowingUpdate) {
                    Task { await checkForUpdatesManually() }
                }
            }

            ServerSettingsSections(page: .updates)

            SettingsSection(title: String(localized: "Server behavior")) {
                ServerSettingsSections(page: .titles)
                SettingsToggleRow(title: SettingsIndex.systemScreen.title, systemImage: "display", isOn: $showsScreen,
                                  accessibilityIdentifier: SettingsIndex.systemScreen.id)
            }

            if showsAgentHome {
                SettingsSection(title: String(localized: "Agent home")) {
                    AgentBackupSettingsRow(backup: backup, archiveDownload: archiveDownload, server: server) { backupConfirmation = $0 }
                    AgentRestoreSettingsRow(restore: restore, archiveDownload: archiveDownload, server: server) {
                        if restore.status?.job?.recoveryUrl != nil {
                            isReplacingRecoveryBackup = true
                        } else {
                            showsRestoreImporter = true
                        }
                    } confirm: { restoreConfirmation = $0 }
                }
            }

            SettingsSection(title: String(localized: "Feedback")) {
                FeedbackSettingsRow(feedback: feedback, entry: .systemSendFeedback)
                SettingsToggleRow(title: SettingsIndex.systemFeedbackOnScreenshot.title, systemImage: "camera.viewfinder",
                                  isOn: $feedbackOnScreenshot, accessibilityIdentifier: SettingsIndex.systemFeedbackOnScreenshot.id)
            }
        }
        .task(id: notifications.completedUpdateID) {
            await model.load(settingsStore: settingsStore, postUpdate: notifications.completedUpdateID != nil, onAPIError: handleAPIError)
        }
        .updatingPresentation(localNotifications, isEnabled: sharedNotifications == nil, onAPIError: handleAPIError)
        .task(id: sharedNotifications == nil && localNotifications.needsFastPolling) {
            guard sharedNotifications == nil, localNotifications.needsFastPolling else { return }
            await localNotifications.refreshWhileActive(onRefresh: {})
        }
        .task { await backup.load(on: server) }
        .task(id: backup.poll) { await backup.pollStatus(on: server) }
        .task { await restore.load(on: server) }
        .task(id: restore.shouldPoll) { await restore.pollStatus(on: server) }
        .onDisappear {
            archiveDownload.stop()
            interruptConfirmation = nil
            agentConfirmation = nil
            model.discardConfirmation()
        }
        .sheet(item: $archiveDownload.shareItem) { item in
            SessionExportShareSheet(fileURL: item.fileURL)
                .presentationDetents([.medium, .large])
                .ignoresSafeArea()
        }
        .alert("Create Agent-home backup?", isPresented: isConfirmingBackup, presenting: backupConfirmation) { status in
            Button("Cancel", role: .cancel) {}
            Button("Create backup") {
                Task { await backup.apply(.create, on: server, confirmed: status) }
            }
        } message: { status in
            Text("Server: \(status.server)\nOwning profile: \(status.profile)\n\nThe backup includes every profile and can contain credentials. Keep the archive private.")
        }
        .fileImporter(isPresented: $showsRestoreImporter, allowedContentTypes: [.zip]) { result in
            switch result {
            case let .success(archive): Task { await restore.stage(archive, on: server) }
            case let .failure(error): restore.failedToOpenArchive(error)
            }
        }
        .alert("Replace recovery backup?", isPresented: $isReplacingRecoveryBackup) {
            Button("Cancel", role: .cancel) {}
            Button("Choose archive") { showsRestoreImporter = true }
        } message: {
            Text("Staging a new archive removes the current recovery backup from the server. Download it first if you need to keep it.")
        }
        .alert("Restore Agent home?", isPresented: isConfirmingRestore, presenting: restoreConfirmation) { status in
            Button("Cancel", role: .cancel) {}
            Button("Restore", role: .destructive) { Task { await restore.confirm(status, on: server) } }
        } message: { status in
            if let job = status.job {
                Text("Restore \(job.fileName) to \(status.profile) on \(status.server)? Files and sessions can be overwritten.")
            }
        }
        .refreshesLive(showsStatus: false) {
            await loadServerSettings()
            async let backupStatus: Void = backup.load(on: server)
            async let restoreStatus: Void = restore.load(on: server)
            _ = await (backupStatus, restoreStatus)
        }
    }

    /// Owns the System page so its sheet, alerts and loads attach once, to the page. On a `Group` or `Section` of rows,
    /// SwiftUI copies them onto every row, and a copy that never presented dismisses Settings itself (TAL-2248).
    var body: some View {
        systemPage
        .alert("Install Hermes Agent update?", isPresented: isConfirmingAgent { if case .revision = $0 { true } else { false } }, presenting: agentConfirmation) { confirmation in
            agentConsentActions(confirmation, title: "Install")
        } message: { _ in
            Text(agentConfirmationMessage)
        }
        .alert("Install Talaria Web update?", isPresented: isConfirmingAgent { $0.target == .webui }, presenting: agentConfirmation) { confirmation in
            agentConsentActions(confirmation, title: "Update anyway")
        } message: { _ in
            Text(agentConfirmationMessage)
        }
        .alert("Refresh dashboards and update?", isPresented: isConfirmingAgent { if case .refresh = $0 { true } else { false } }, presenting: agentConfirmation) { confirmation in
            agentConsentActions(confirmation, title: "Refresh and update")
        } message: { confirmation in
            Text(agentConsentMessage(confirmation))
        }
        .alert("Interrupt chats and update?", isPresented: isConfirmingInterrupt, presenting: interruptConfirmation) { confirmation in
            Button("Cancel", role: .cancel) { interruptConfirmation = nil }
            Button("Update anyway", role: .destructive) {
                interruptConfirmation = nil
                Task { await applyServerUpdate(interrupting: confirmation) }
            }
        } message: { confirmation in
            Text("This interrupts \(confirmation.runs) running chats to update Talaria Web.")
        }
        .alert(forcedCheckAlertTitle, isPresented: $isPresentingForcedCheckResult) {
            if case .updateAvailable = model.forcedCheckOutcome {
                Button("Update") {
                    Task { await applyServerUpdate() }
                }
                Button("Dismiss", role: .cancel) {}
            } else {
                Button("OK", role: .cancel) {}
            }
        } message: {
            Text(forcedCheckAlertMessage)
        }
    }

    private var isConfirmingBackup: Binding<Bool> {
        Binding(get: { backupConfirmation != nil }, set: { if !$0 { backupConfirmation = nil } })
    }

    private var notifications: UpdateNotificationCenterViewModel { sharedNotifications ?? localNotifications }

    private var webUpdateAvailable: Bool {
        model.status.version != nil && model.updateTargets?.webui?.canApply == true
    }

    /// The Web check describes the server only while the App reaches it.
    private var webInfo: UpdateTargetInfo? {
        model.status.version == nil ? nil : model.updateTargets?.webui
    }

    /// The Agent-home group shows once one of its rows has something to show.
    private var showsAgentHome: Bool {
        backup.status?.available == true || restore.status.map { $0.available || $0.job != nil } == true
            || backup.error != nil || restore.error != nil
            || [.setting(.systemAgentBackup), .setting(.systemAgentRestore)].contains(scrollAnchor)
    }

    private func isConfirmingAgent(_ offers: @escaping (UpdatesApplyResponse.AgentConfirmation) -> Bool) -> Binding<Bool> {
        func isThisOffer() -> Bool { agentConfirmation.map(offers) ?? false }
        // The revision alert can be dismissing as the server offers a dashboard refresh.
        return Binding(get: isThisOffer, set: { if !$0, isThisOffer() { agentConfirmation = nil } })
    }

    @ViewBuilder
    private func agentConsentActions(_ confirmation: UpdatesApplyResponse.AgentConfirmation, title: LocalizedStringKey) -> some View {
        Button("Cancel", role: .cancel) { Task { await model.declineConfirmation(onAPIError: handleAPIError) } }
        Button(title, role: .destructive) {
            agentConfirmation = nil
            Task { await applyServerUpdate(target: confirmation.target, confirming: confirmation) }
        }
    }

    private func agentConsentMessage(_ confirmation: UpdatesApplyResponse.AgentConfirmation) -> String {
        guard case let .refresh(_, services, revision) = confirmation else { return agentConfirmationMessage }
        return [agentConfirmationMessage, services.joined(separator: ", "), revision]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    private var isConfirmingInterrupt: Binding<Bool> {
        Binding(get: { interruptConfirmation != nil }, set: { if !$0 { interruptConfirmation = nil } })
    }

    private var isConfirmingRestore: Binding<Bool> {
        Binding(get: { restoreConfirmation != nil }, set: { if !$0 { restoreConfirmation = nil } })
    }
}

private extension ServerUpdateSettingsSection {
    /// TAL-2847: one Versions row, with the apply outcome this visit had for its target.
    func componentRow(_ target: UpdateTarget, version: String?, info: UpdateTargetInfo?, canApply: Bool,
                      @ViewBuilder actions: () -> some View) -> some View {
        let phase = updatePhase(for: target)
        let hasProblem: Bool = switch phase {
        case .blocked, .failed: true
        case .applying, .idle, .agentConfirmation: false
        }
        return SystemComponentRow(
            target: target, line: ComponentUpdateLine(version: model.isLoading ? nil : version, info: info), info: info,
            note: problemNote(phase) ?? agentSupportNote(target, info: info),
            update: canApply || hasProblem ? .init(isLoading: model.isApplying && model.lastTarget == target && model.lastVersion == nil) {
                Task { await applyServerUpdate(target: target) }
            } : nil,
            isUpdateDisabled: model.isCheckingForUpdates || model.isApplying || notifications.isFollowingUpdate,
            server: server
        ) {
            actions()
            if case let .blocked(_, confirmation?) = phase {
                SettingsButton(String(localized: "Update anyway"), systemImage: "exclamationmark.triangle", style: .bare, tint: .orange,
                               identifier: "\(target.settingsEntry.id)-update-anyway") {
                    interruptConfirmation = confirmation
                }
                .disabled(model.isCheckingForUpdates)
            }
        }
    }

    private var connectionLabel: String {
        if model.isLoading { return String(localized: "Loading") }
        switch model.status {
        case .connected: return String(localized: "Connected")
        case .unavailable: return String(localized: "Unavailable")
        case .unknown: return String(localized: "Unknown")
        }
    }

    private var connectionTone: Color {
        if model.isLoading { return .secondary }
        switch model.status {
        case .connected: return .green
        case .unavailable: return .orange
        case .unknown: return .secondary
        }
    }

    private var forcedCheckAlertTitle: String {
        switch model.forcedCheckOutcome {
        case let .updateAvailable(behind):
            behind > 0 ? String(localized: "Update available · \(behind) behind") : String(localized: "Update available")
        case .upToDate: String(localized: "You're up to date")
        case .manual: String(localized: "Update on the server")
        case .disabled: String(localized: "Update checks are off")
        case .error, .none: String(localized: "Couldn't check for updates")
        }
    }

    private var forcedCheckAlertMessage: String {
        switch model.forcedCheckOutcome {
        case .updateAvailable:
            String(localized: "This pulls the latest Hermes server version and restarts it. Active chats may be interrupted briefly; the app reconnects when the server is back.")
        case .upToDate:
            String(localized: "The Hermes server is running the latest version.")
        case .manual:
            String(localized: "This server can't update itself from the app. Update it where it's installed.")
        case .disabled:
            String(localized: "Update checks are turned off on this server.")
        case .error, .none:
            String(localized: "Something went wrong reaching the server. Try again in a moment.")
        }
    }

    /// TAL-2836: the newest Web version that keeps the installed Agent supported, when the newest does not.
    @ViewBuilder
    private var compatibleWebInstall: some View {
        if webUpdateAvailable, let ref = model.updateTargets?.webui?.agentCompatibleRef {
            // Words, not a glyph: the version it installs is what tells it apart from Update.
            SettingsButton(String(localized: "Install \(ref)"),
                           isLoading: model.isApplying && model.lastTarget == .webui && model.lastVersion == ref, style: .bare,
                           tint: .accentColor,
                           identifier: "\(UpdateTarget.webui.settingsEntry.id)-install-compatible") {
                Task { await applyServerUpdate(version: ref) }
            }
            .disabled(model.isCheckingForUpdates || model.isApplying || notifications.isFollowingUpdate)
        }
    }

    /// TAL-2836: whether this Web update keeps the installed Agent supported, in the server's words.
    private func agentSupportNote(_ target: UpdateTarget, info: UpdateTargetInfo?) -> (text: String, tone: Color)? {
        guard target == .webui, webUpdateAvailable, let label = info?.agentSupportLabel else { return nil }
        return (label, info?.agentSupport == "unsupported" ? .orange : .secondary)
    }

    private func problemNote(_ phase: ServerUpdateModel.ApplyPhase) -> (text: String, tone: Color)? {
        switch phase {
        case let .blocked(message, _):
            (message.isEmpty ? String(localized: "The server is busy with active work. Wait for it to finish, then retry.") : message, .secondary)
        case let .failed(failure):
            (failureMessage(failure), .orange)
        case .applying, .idle, .agentConfirmation:
            nil
        }
    }

    private func updatePhase(for target: UpdateTarget) -> ServerUpdateModel.ApplyPhase {
        model.lastTarget == target ? model.applyPhase : .idle
    }

    private func failureMessage(_ failure: ServerUpdateModel.Failure) -> String {
        switch failure {
        case .couldNotStart:
            String(localized: "Could not reach the server to start the update.")
        case let .server(message):
            message.isEmpty ? String(localized: "The update could not be applied.") : message
        }
    }

    private func loadServerSettings() async {
        await model.load(settingsStore: settingsStore, onAPIError: handleAPIError)
    }

    private func applyServerUpdate(
        target: UpdateTarget = .webui,
        version: String? = nil,
        interrupting confirmation: UpdatesApplyResponse.InterruptConfirmation? = nil,
        confirming agentConsent: UpdatesApplyResponse.AgentConfirmation? = nil
    ) async {
        await model.apply(target: target, version: version, interrupting: confirmation, confirming: agentConsent,
                          notifications: notifications, onAPIError: handleAPIError)
        if case let .agentConfirmation(offer, message) = model.applyPhase {
            agentConfirmationMessage = message
            agentConfirmation = offer
        }
    }

    private func checkForUpdatesManually() async {
        if await model.checkForUpdates(onAPIError: handleAPIError) {
            isPresentingForcedCheckResult = true
        }
    }

    private func handleAPIError(_ error: Error) {
        authManager.handleAPIError(error, server: server)
    }
}
