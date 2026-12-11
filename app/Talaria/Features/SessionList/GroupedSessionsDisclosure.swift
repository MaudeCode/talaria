import SwiftUI
import TalariaKit

/// One collapsible sidebar group (TAL-482, TAL-3122): its caption and count, and its first rows while open. Each group
/// remembers on this device whether it is open, collapsed until the user opens it.
struct GroupedSessionsDisclosure: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.sessionRowStyle) private var rowStyle
    let group: CollapsibleSessionGroup
    let viewModel: SessionListViewModel
    let isSearchActive: Bool
    let searchText: String
    let selectedSessionID: String?
    let actions: SessionListRowActions
    let viewAll: () -> Void
    var showsHeading = true
    @AppStorage private var storedIsExpanded: Bool

    init(group: CollapsibleSessionGroup, viewModel: SessionListViewModel, isSearchActive: Bool, searchText: String,
         selectedSessionID: String?, actions: SessionListRowActions, viewAll: @escaping () -> Void, showsHeading: Bool = true) {
        self.group = group
        self.viewModel = viewModel
        self.isSearchActive = isSearchActive
        self.searchText = searchText
        self.selectedSessionID = selectedSessionID
        self.actions = actions
        self.viewAll = viewAll
        self.showsHeading = showsHeading
        _storedIsExpanded = AppStorage(
            wrappedValue: SessionSidebarDisclosureSettings.defaultGroupIsExpanded,
            SessionSidebarDisclosureSettings.groupIsExpandedKey(kind: group.kind)
        )
    }

    private var title: String { group.title }
    private var sessions: [SessionSummary] { group.sessions }
    private var totalCount: Int { group.totalCount }
    private var countIsPartial: Bool { group.countIsPartial }
    private var userIsExpanded: Binding<Bool> {
        $storedIsExpanded.animation(SessionListMotion.disclosureAnimation(reduceMotion: reduceMotion))
    }

    private var expandAccessibilityLabel: String {
        switch group.kind {
        case "scheduled": String(localized: "Expand scheduled sessions")
        case "webhook": String(localized: "Expand webhook sessions")
        default: String(localized: "Expand \(title)")
        }
    }

    private var collapseAccessibilityLabel: String {
        switch group.kind {
        case "scheduled": String(localized: "Collapse scheduled sessions")
        case "webhook": String(localized: "Collapse webhook sessions")
        default: String(localized: "Collapse \(title)")
        }
    }

    private var isExpanded: Bool { isSearchActive || storedIsExpanded }
    private var displayedSessions: [SessionSummary] {
        isSearchActive ? sessions : Array(sessions.prefix(5))
    }

    var body: some View {
        if showsHeading {
            header
                .accessibilityLabel(
                    isSearchActive
                        ? title
                        : isExpanded
                            ? collapseAccessibilityLabel
                            : expandAccessibilityLabel
                )
        }

        if isExpanded {
            let rows = SessionInteractiveRow.rows(displayedSessions, viewModel: viewModel, selectedSessionID: selectedSessionID,
                                                  actions: actions, searchText: searchText, style: rowStyle)
            ForEach(rows, id: \.session.id) { row in
                SessionListRow(row: row)
                    .transition(SessionListMotion.disclosureContentTransition(reduceMotion: reduceMotion))
            }

            if !isSearchActive && sessions.count > 5 {
                HapticButton(action: viewAll) {
                    HStack(spacing: 12) {
                        Image(systemName: "magnifyingglass")
                            .frame(width: 24)
                        Text("View all")
                            .font(.subheadline.weight(.medium))
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.forward")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 24)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .sessionsScreenListRow()
                .transition(SessionListMotion.disclosureContentTransition(reduceMotion: reduceMotion))
            }
        }
    }
    private func toggle() {
        guard !isSearchActive else { return }
        userIsExpanded.wrappedValue.toggle()
    }

    @ViewBuilder
    private var header: some View {
        if rowStyle == .sidebar {
            SidebarSectionHeader(title: title, isCompact: true, toggle: toggle) {
                Text(verbatim: countIsPartial ? "\(totalCount.formatted())+" : totalCount.formatted())
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary)
                SidebarDisclosureChevron(isExpanded: isExpanded)
            }
        } else {
            SidebarDisclosureButton(
                title: title,
                assetImage: SidebarSourceIcon.assetImage(for: group.kind),
                systemImage: SidebarSourceIcon.systemImage(for: group.kind),
                isExpanded: isExpanded,
                action: toggle
            ) {
                Text(verbatim: countIsPartial ? "\(totalCount.formatted())+" : totalCount.formatted())
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .background(.thinMaterial, in: Capsule())
            }
            .padding(.horizontal, 24)
            .padding(.top, isSearchActive ? 16 : 12)
            .sessionsScreenListRow()
        }
    }

}

/// TAL-3122: the one icon table for outside chat sources (Settings › Navigation, by source id) and the sidebar groups
/// they file under (by group kind); a discovered plugin source shows a puzzle piece.
enum SidebarSourceIcon {
    static func systemImage(for id: String) -> String {
        switch id {
        case "scheduled": "calendar.badge.clock"
        case "cron": "clock.arrow.2.circlepath"
        case "webhook": "bolt.horizontal.circle"
        case "cli": "terminal"
        case "claude_code": "chevron.left.forwardslash.chevron.right"
        case "messaging": "message"
        case "kanban": "rectangle.split.3x1"
        default: "puzzlepiece.extension"
        }
    }

    /// The drawn asset the sidebar shows in place of the symbol, where one exists.
    static func assetImage(for id: String) -> String? {
        id == "scheduled" ? "LucideCalendarClock" : nil
    }
}
