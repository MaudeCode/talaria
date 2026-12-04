import SwiftUI
import TalariaKit
import UserNotifications

/// The Settings modal's navigation: pages push over the category list at compact width; at regular width (the unfolded
/// Duo, iPad) the list sits in a leading column beside the open page, the first category open by default (TAL-2845).
/// `path` is the modal's route either way: its first pane is the list's selection, the rest the open page's stack.
/// The list's search lives here too, so the query survives the list moving between layouts.
struct SettingsNavigation<Root: View, Page: View>: View {
    @Binding var path: [SettingsPane]
    let close: () -> Void
    @ViewBuilder let root: (Binding<SettingsPane?>, SidebarSearchPull) -> Root
    @ViewBuilder let page: (SettingsPane) -> Page
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var search = SidebarSearchPull()

    static var firstPane: SettingsPane { .category(SettingsCategory.rootCategories[0]) }

    var body: some View {
        let regular = horizontalSizeClass == .regular
        // One page stack in one place at both widths, so a fold keeps every open page, including those a page pushes
        // without a route (a picker and its draft). At regular width the list moves out of that stack into a column
        // beside it. Two stacks rather than NavigationSplitView: in a sheet as narrow as the unfolded Duo's, the split
        // view overlays its list on the page or collapses it behind a sidebar button.
        HStack(spacing: 0) {
            if regular {
                NavigationStack { closable(root(selection(regular: true), search)) }
                    .environment(\.sidebarSelectionFill, Color(.secondarySystemFill))
                    .frame(width: 270)
                Divider().ignoresSafeArea()
            }
            NavigationStack(path: regular ? Binding { openPath } set: { path = $0.isEmpty ? [openPath[0]] : $0 } : $path) {
                Group {
                    if regular { Color.clear } else { closable(root(selection(regular: false), search)) }
                }
                .navigationDestination(for: SettingsPane.self) { pane in
                    if regular {
                        // The list beside the page is the way back from a category's own page.
                        pushed(pane).navigationBarBackButtonHidden(pane == openPath[0])
                    } else {
                        closable(pushed(pane))
                    }
                }
            }
        }
        // The page open at regular width stays in `path`, so a fold to compact width keeps it pushed over the list.
        .onChange(of: regular, initial: true) { _, isRegular in
            if isRegular, path.isEmpty { path = [Self.firstPane] }
        }
    }

    /// The route at regular width, which always has a page open.
    private var openPath: [SettingsPane] { path.isEmpty ? [Self.firstPane] : path }

    /// The list's selection: picking a category opens its page in place of the last one, without a push animation.
    private func selection(regular: Bool) -> Binding<SettingsPane?> {
        Binding {
            regular ? openPath[0] : path.first
        } set: { pane in
            var transaction = Transaction()
            transaction.disablesAnimations = regular
            withTransaction(transaction) { path = pane.map { [$0] } ?? (regular ? [Self.firstPane] : []) }
        }
    }

    /// NavigationStack does not install a toolbar on its hosted pages; the list and pushed pages carry Close.
    private func closable(_ content: some View) -> some View {
        content.toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button(action: close) { Image(systemName: "xmark") }
                    .accessibilityLabel("Close")
            }
            .overflowPriority(.done, includesHorizontal: true)
        }
    }

    private func pushed(_ pane: SettingsPane) -> some View {
        page(pane).adaptiveSecondaryNavigationTitle()
    }
}

/// The category directory at the root of the Settings modal.
struct SettingsView: View {
    let server: URL
    var profileName: String?
    var serverName: String?
    @Binding var selection: SettingsPane?
    /// The search `SettingsNavigation` keeps across layouts; a list hosted on its own keeps its own.
    var navigationSearch: SidebarSearchPull?
    @State private var ownSearch = SidebarSearchPull()
    @State private var notificationStatus: UNAuthorizationStatus?
    /// The rereads a write or a return to the app starts; closing Settings cancels them.
    @State private var reads = ScreenReads()
    @AppStorage(AppTheme.storageKey) private var appThemeRawValue = AppTheme.system.rawValue
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    private var search: SidebarSearchPull { navigationSearch ?? ownSearch }

    var body: some View {
        ServerSettingsScope(server: server) { store in directory(store) }.id(server)
    }

    private func directory(_ settingsStore: ServerSettingsStore) -> some View {
        VStack(spacing: 0) {
            if search.isSearchPresented {
                SettingsPickerSearchField(text: Bindable(search).text, prompt: "Search settings", clearLabel: "Close search",
                                          autofocus: true) {
                    search.text = ""
                    search.isSearchPresented = false
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }
            categories(settingsStore)
        }
        // The open field moves the list below the bar; this keeps the full-screen cover opaque behind the bar.
        .background(Color(.systemBackground).ignoresSafeArea())
        .toolbar {
            SearchToolbarItem(pull: search, usesBottomBar: horizontalSizeClass == .compact,
                              label: "Search settings", identifier: "settings-search-button")
        }
        // The rows' state is read on appear, each time a page closes or another opens beside the list, after each write
        // this server accepts (a page beside the list edits what its row shows), and on return to the app (iOS
        // notification permission changes in the Settings app).
        .task(id: selection) { await readRowState(settingsStore) }
        .onReceive(NotificationCenter.default.publisher(for: .talariaServerWriteCompleted)) { notification in
            guard notification.object as? URL == server else { return }
            reads.start { await readRowState(settingsStore) }
        }
        .onReceive(NotificationCenter.default.publisher(for: .talariaReturnedToForeground)) { _ in
            reads.start { await readRowState(settingsStore) }
        }
        .ownsReads(reads)
    }

    private func readRowState(_ settingsStore: ServerSettingsStore) async {
        async let overview: Void = settingsStore.loadOverview()
        notificationStatus = await NotificationSettingsServices.system.readAuthorization()
        await overview
    }

    private func categories(_ settingsStore: ServerSettingsStore) -> some View {
        SettingsPage(title: String(localized: "Settings"), largeTitle: true) {
            if search.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                SectionSelectionRow(item: .userProfile, selection: $selection) {
                    UserProfileSettingsRow(subtitle: accountSubtitle)
                }
                .accessibilityIdentifier("settings-user-profile")

                ForEach(SettingsCategory.Group.allCases) { group in
                    SidebarSectionHeader(title: group.title) {
                        if let detail = groupDetail(group) {
                            Text(detail)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    if group == .device {
                        SectionSelectionRow(item: .appleAccount, selection: $selection) {
                            AppleAccountSettingsRow()
                        }
                        .accessibilityHint("Opens Apple account, iCloud sync, and Talaria Relay settings.")
                        .accessibilityIdentifier("settings-apple-account")
                    }
                    ForEach(SettingsCategory.rootCategories.filter {
                        $0.group == group && ($0 != .tools || settingsStore.showsTools)
                    }) { category in
                        categoryRow(category, overview: settingsStore.overview)
                    }
                }
            } else {
                let results = SettingsIndex.search(search.text)
                if results.isEmpty {
                    ContentUnavailableView.search(text: search.text)
                        .listRowSeparator(.hidden)
                }
                ForEach(results) { entry in
                    SectionSelectionRow(item: .indexed(.setting(entry)), selection: $selection) {
                        SettingsItemRow(title: entry.title, subtitle: "\(entry.categoryTitle) · \(entry.section)",
                                        accessibilityIdentifier: "settings-search-\(entry.id)")
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(entry.title)
                    .accessibilityValue(entry.categoryTitle)
                    .accessibilityIdentifier("settings-search-\(entry.id)")
                }
            }
            if let error = settingsStore.errorMessage { SettingsErrorFootnote(SettingsErrorText(error)) }
        }
    }

    private func categoryRow(_ category: SettingsCategory, overview: SettingsOverview?) -> some View {
        let state = rowState(category, overview: overview)
        return SectionSelectionRow(item: .category(category), selection: $selection) {
            SettingsItemRow(title: category.title, value: state?.isChip == false ? state?.text : nil) {
                SettingsIconTile(systemImage: category.systemImage)
            } badges: {
                if let state, state.isChip { SettingsStatusPill(label: state.text, tint: state.tint, showsDot: category == .system) }
            }
        }
        .accessibilityLabel(category.title)
        .accessibilityValue(state?.text ?? "")
        .accessibilityIdentifier("settings-category-\(category.id)")
    }

    /// One trailing state per row, only where it says something: device state for Appearance and Notifications, the
    /// server's overview for the Profile rows and System (TAL-2845).
    private func rowState(_ category: SettingsCategory, overview: SettingsOverview?) -> (text: String, isChip: Bool, tint: Color)? {
        switch category {
        case .appearance:
            return AppTheme(rawValue: appThemeRawValue).map { ($0.title, false, .secondary) }
        case .notificationsAndHaptics:
            return notificationStatus == .denied || notificationStatus == .notDetermined
                ? (String(localized: "Off"), true, .orange) : nil
        case .models:
            return overview?.defaultModelLabel.map { ($0, false, .secondary) }
        case .providers:
            return overview?.providersConfigured.map { ($0.formatted(), false, .secondary) }
        case .tools:
            return overview?.toolsEnabled.map { (String(localized: "\($0) on"), false, .secondary) }
        case .system:
            return overview?.updatePending == true ? (String(localized: "Update"), true, .accentColor) : nil
        default:
            return nil
        }
    }

    /// "<server> · <profile>" under the user's name.
    private var accountSubtitle: String {
        let host = groupDetail(.server) ?? server.absoluteString
        guard let profileName, !profileName.isEmpty else { return host }
        return "\(host) · \(profileName)"
    }

    private func groupDetail(_ group: SettingsCategory.Group) -> String? {
        switch group {
        case .profile: profileName
        case .server: serverName?.isEmpty == false ? serverName : server.host ?? server.absoluteString
        case .interface, .device: nil
        }
    }
}

/// The page a Settings row opens.
struct SettingsPaneView: View {
    @Bindable var authManager: AuthManager
    let server: URL
    let pane: SettingsPane
    var feedback: FeedbackComposer?
    var onProfileChanged: () async -> Void = {}

    var body: some View {
        ServerSettingsScope(server: server) { _ in page }.id(server)
    }

    @ViewBuilder
    private var page: some View {
        switch pane {
        case .indexed(let anchor):
            if let entry = anchor.entry {
                SettingsPaneView(authManager: authManager, server: server, pane: entry.page,
                                 feedback: feedback,
                                 onProfileChanged: onProfileChanged)
                    .environment(\.settingsScrollAnchor, anchor)
            } else {
                categoryPage(anchor.category)
            }
        case .userProfile:
            UserProfileSettingsView(authManager: authManager)
        case .appleAccount:
            AppleAccountSettingsView(authManager: authManager, server: server)
        case .providerQuotaWidget:
            ProviderQuotaWidgetAppearanceView()
        case .sidebarQuotas:
            ProviderQuotaSidebarDisplayView()
        case .widgetProfiles:
            ProviderQuotaWidgetProfilesView()
        case .toolCalls:
            ToolCallsSettingsView()
        case .category(let category):
            categoryPage(category)
        }
    }

    @ViewBuilder
    private func categoryPage(_ category: SettingsCategory) -> some View {
        switch category {
        case .appearance:
            AppearanceSettingsView(authManager: authManager)
        case .notificationsAndHaptics:
            NotificationsHapticsSettingsView(authManager: authManager)
        case .navigation:
            NavigationSettingsView(server: server)
        case .speech:
            SpeechSettingsView(authManager: authManager, server: server)
        case .models:
            ModelsSettingsView(server: server)
        case .profiles:
            DefaultProfilePickerView(server: server, currentDefaultProfileName: nil) { _ in
                Task { await onProfileChanged() }
            }
        case .workspaces:
            WorkspaceManagerView(server: server, isPage: true, onRegistryChanged: {})
        case .tools:
            SettingsCategoryPage(category: .tools) { ServerSettingsSections(page: .tools) }
        case .logs:
            LogsSettingsView(server: server)
        case .system:
            ServerUpdateSettingsSection(authManager: authManager, server: server, feedback: feedback)
        case .chats:
            ChatsSettingsView()
        case .liveActivitiesAndWidgets:
            LiveActivitiesWidgetsSettingsView()
        case .siriAndShortcuts:
            SiriShortcutsSettingsView()
        case .servers:
            ServersSettingsView(authManager: authManager)
        case .providers:
            ProvidersSettingsView(server: server)
        case .dataAndStorage:
            DataStorageSettingsView(server: server)
        case .about:
            AboutSettingsView(feedback: feedback)
        case .developer:
            #if DEBUG
            DeveloperSettingsView()
            #else
            EmptyView()
            #endif
        }
    }
}

#Preview {
    NavigationStack {
        SettingsView(server: URL(string: "https://webui.example.test")!, selection: .constant(nil))
    }
}
