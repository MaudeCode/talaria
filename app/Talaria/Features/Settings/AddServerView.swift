import SwiftUI
import TalariaKit

/// The one Add Server sheet (TAL-2050): first launch's onboarding ends in it, and Settings, the server switcher and an
/// add-server link open it. Continue probes the address and shows the server's version or the error; the password and
/// SSO rows the server asks for appear after that. Headers and identity sit on the Connection options page.
struct AddServerView: View {
    @Bindable var authManager: AuthManager
    @Environment(\.dismiss) private var dismiss

    @State private var model: AddServerViewModel
    @State private var displayName = ""
    @State private var initials = ""
    @State private var colorHex = HeaderLogoColor.defaultHex
    @State private var isPresentingRestore = false
    @State private var reads = ScreenReads()
    /// SSO runs outside `reads`, since its browser sheet covers this one; Cancel ends it.
    @State private var signIn: Task<Void, Never>?

    /// `prefill` is an add-server link's server (TAL-2623); the view still adds nothing until it is submitted. Its
    /// `failure`, why a build's preloaded server did not sign in (TAL-2867), shows until Continue retries.
    init(authManager: AuthManager, prefill: TalariaDeepLink.AddServer? = nil) {
        _authManager = Bindable(authManager)
        _model = State(initialValue: AddServerViewModel(
            serverURLString: prefill?.url ?? "",
            password: prefill?.password ?? "",
            failure: prefill?.failure
        ))
        _displayName = State(initialValue: prefill?.name ?? "")
    }

    private var derivedHost: String {
        (try? AuthManager.normalizedServerURL(from: model.serverURLString))?.host ?? ""
    }

    /// A server already in the list, which Continue signs in again (TAL-2623).
    private var registeredAccount: ServerAccount? {
        guard let url = try? AuthManager.normalizedServerURL(from: model.serverURLString) else { return nil }
        return authManager.servers.first { $0.id == url.absoluteString }
    }

    var body: some View {
        NavigationStack {
            SidebarList {
                SettingsSection(title: String(localized: "Server")) {
                    SettingsTextFieldRow(
                        title: String(localized: "Address"),
                        text: $model.serverURLString,
                        placeholder: "100.64.0.1:8787",
                        keyboardType: .URL,
                        autocapitalization: .never,
                        submitLabel: .go,
                        onSubmit: submit
                    )
                    .disabled(model.isWorking)

                    if model.showsPassword {
                        SettingsTextFieldRow(
                            title: String(localized: "Password"),
                            text: $model.password,
                            placeholder: String(localized: "Server password"),
                            autocapitalization: .never,
                            isSecure: true,
                            submitLabel: .go,
                            onSubmit: submit
                        )
                        .disabled(model.isWorking)
                    }

                    if model.canSignInWithOIDC {
                        SettingsButton(String(localized: "Continue with SSO"), action: signInWithSSO)
                        .disabled(!model.canSubmit)
                    }

                    status
                }

                SettingsSection(title: String(localized: "Connection")) {
                    NavigationLink {
                        ConnectionOptionsPage(
                            headers: $model.customHeaders,
                            displayName: $displayName,
                            initials: $initials,
                            colorHex: $colorHex,
                            fallbackName: derivedHost
                        )
                    } label: {
                        SettingsAccessoryRow(
                            title: String(localized: "Connection options"),
                            value: model.customHeaders.isEmpty ? nil : model.customHeaders.count.formatted(),
                            systemImage: "slider.horizontal.3"
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(model.isWorking)

                    // First launch can bring back a setup synced through iCloud instead of typing it again (TAL-91).
                    if authManager.state == .unconfigured {
                        SettingsButton(String(localized: "Restore from iCloud")) { isPresentingRestore = true }
                            .disabled(model.isWorking)
                    }
                }
            }
            .background(Color(.systemBackground))
            .navigationTitle("Add server")
            .navigationBarTitleDisplayMode(.inline)
            .sheetActions(confirm: "Continue", isEnabled: model.canSubmit, confirmIdentifier: "add-server-continue",
                          onCancel: cancel, onConfirm: submit)
        }
        .ownsReads(reads)
        .accessibilityIdentifier("add-server-sheet")
        .adaptiveFormPresentation()
        // While a check or sign-in runs, Cancel, which ends it, is the way out.
        .interactiveDismissDisabled(model.isWorking)
        .sheet(isPresented: $isPresentingRestore) {
            NavigationStack {
                AppleAccountSettingsView(authManager: authManager, server: nil)
            }
        }
        // Signing a listed server in again keeps its identity unless it is edited here.
        .onChange(of: registeredAccount?.id, initial: true) {
            guard let account = registeredAccount else { return }
            displayName = account.displayName
            initials = account.initials
            colorHex = account.headerLogoColorHex
        }
    }

    @ViewBuilder
    private var status: some View {
        if model.isWorking {
            SettingsFootnote(String(localized: "Checking server…"))
        } else if let errorMessage = model.errorMessage {
            Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                .font(AppFont.footnote())
                .foregroundStyle(.orange)
                .frame(maxWidth: .infinity, alignment: .leading)
        } else if let version = model.serverVersion {
            SettingsFootnote(String(localized: "Talaria Web \(version)"))
        }
    }

    /// Continue's probe is a read of this sheet: closing the sheet cancels it before it can add the server.
    private func submit() {
        if model.continuesWithSSO { return signInWithSSO() }
        reads.start {
            if let url = await model.submit(authManager: authManager) { finishAdding(url) }
        }
    }

    private func signInWithSSO() {
        signIn = Task {
            if let url = await model.signInWithOIDC(authManager: authManager) { finishAdding(url) }
        }
    }

    private func cancel() {
        signIn?.cancel()
        dismiss()
    }

    /// The identity chosen here applies to the added server, on first launch as from Settings.
    private func finishAdding(_ url: URL) {
        authManager.applyAddedServerIdentity(url, displayName: displayName, initials: initials, headerLogoColorHex: colorHex)
        dismiss()
    }
}

/// Add Server's Connection options: the headers sent to the server and its identity in this app.
private struct ConnectionOptionsPage: View {
    @Binding var headers: [CustomHeader]
    @Binding var displayName: String
    @Binding var initials: String
    @Binding var colorHex: String
    let fallbackName: String

    var body: some View {
        SettingsPage(title: String(localized: "Connection options")) {
            SettingsSection(title: String(localized: "Connection headers"), help: CustomHeadersEditor.helpText) {
                CustomHeadersEditor(headers: $headers, showsHelpHeader: false)
            }

            SettingsSection(title: String(localized: "Identity"), help: SettingsSectionHelp.identityMessage) {
                ServerIdentityEditor(
                    displayName: $displayName,
                    initials: $initials,
                    colorHex: $colorHex,
                    fallbackName: fallbackName
                )
            }
        }
        .navigationTitle("Connection options")
        .navigationBarTitleDisplayMode(.inline)
    }
}
