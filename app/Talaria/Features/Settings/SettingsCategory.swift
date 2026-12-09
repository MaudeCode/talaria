import SwiftUI
import TalariaKit

struct SettingsCategoryPage<Content: View>: View {
    @Environment(ServerSettingsStore.self) private var settingsStore: ServerSettingsStore?
    let category: SettingsCategory
    @ViewBuilder let content: Content

    init(category: SettingsCategory, @ViewBuilder content: () -> Content) {
        self.category = category
        self.content = content()
    }

    var body: some View {
        SettingsPage(title: category.title, indexPage: .category(category)) {
            content
            if category.loadsServerSettings, let error = settingsStore?.errorMessage {
                SettingsErrorFootnote(SettingsErrorText(error))
            }
        }
    }
}

struct SettingsPage<Content: View>: View {
    let title: String
    let indexPage: SettingsPane?
    /// The Settings root's leading title; every other page keeps the inline title beside its back button.
    var largeTitle = false
    @ViewBuilder let content: Content
    @Environment(\.settingsScrollAnchor) private var scrollAnchor
    @Environment(ServerSettingsStore.self) private var settingsStore: ServerSettingsStore?
    @State private var revealedTarget: String?
    @State private var indexedRows: Set<String> = []
    /// Set once the page's server settings have been read: a row that read adds above the target (Chats' Tool calls)
    /// would otherwise push a target revealed before it off screen (TAL-3056).
    @State private var canReveal = false

    init(title: String, indexPage: SettingsPane? = nil, largeTitle: Bool = false, @ViewBuilder content: () -> Content) {
        self.title = title
        self.indexPage = indexPage
        self.largeTitle = largeTitle
        self.content = content()
    }

    var body: some View {
        ScrollViewReader { proxy in
            SidebarList {
                content
            }
            .environment(\.settingsIndexPage, indexPage)
            .environment(\.settingsIndexSection, nil)
            .task(id: scrollAnchor) {
                guard let identifier = scrollAnchor?.identifier else { return }
                if indexPage?.loadsServerSettings == true { await settingsStore?.loadIfNeeded() }
                await Task.yield()
                canReveal = true
                proxy.scrollTo(identifier, anchor: .center)
                reveal(with: proxy)
            }
            .onPreferenceChange(SettingsIndexedRowsKey.self) { identifiers in
                indexedRows = identifiers
                reveal(with: proxy)
            }
        }
        .navigationTitle(title)
        .modifier(SettingsPageTitle(title: title, isLarge: largeTitle))
    }

    /// Centers the anchored row once it is realized, after the page's read, then leaves the scroll to the user.
    private func reveal(with proxy: ScrollViewProxy) {
        guard canReveal, let entry = scrollAnchor?.entry, revealedTarget != entry.id,
              let target = indexedRows.contains(entry.id) ? entry.id : indexedRows.first(where: entry.owns(identifier:)) else { return }
        proxy.scrollTo(target, anchor: .center)
        revealedTarget = entry.id
    }
}

private struct SettingsPageTitle: ViewModifier {
    let title: String
    let isLarge: Bool

    func body(content: Content) -> some View {
        if isLarge {
            content.navigationBarTitleDisplayMode(.large)
        } else {
            content.adaptiveSecondaryNavigationTitle(title: title)
        }
    }
}

extension EnvironmentValues {
    @Entry var settingsIndexPage: SettingsPane?
    @Entry var settingsIndexSection: String?
    @Entry var settingsScrollAnchor: SettingsScrollAnchor?
}

private struct SettingsIndexedRowsKey: PreferenceKey {
    static let defaultValue: Set<String> = []
    static func reduce(value: inout Set<String>, nextValue: () -> Set<String>) { value.formUnion(nextValue()) }
}

/// Adds search anchors to the existing row kit, including unindexed rows for the hosted drift guard.
private struct IndexedSettingsRow: ViewModifier {
    let title: String
    let identifier: String?
    @Environment(\.settingsIndexPage) private var page
    @Environment(\.settingsIndexSection) private var section

    func body(content: Content) -> some View {
        if let page {
            let entry = identifier.flatMap { id in SettingsIndex.allCases.first { $0.page == page && $0.owns(identifier: id) } }
                ?? SettingsIndex.row(title: title, page: page, section: section)
            let id = identifier ?? entry?.id ?? "settings-unindexed-\(title)"
            content
                .id(id)
                .accessibilityIdentifier(id)
                .preference(key: SettingsIndexedRowsKey.self, value: [id])
        } else if let identifier {
            content.accessibilityIdentifier(identifier)
        } else {
            content
        }
    }
}

extension View {
    func indexedSettingsRow(title: String, identifier: String? = nil) -> some View {
        modifier(IndexedSettingsRow(title: title, identifier: identifier))
    }
}
