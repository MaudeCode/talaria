import SwiftUI
import TalariaKit

struct UnreadIndicator: View {
    let label: LocalizedStringKey

    var body: some View {
        Circle()
            .fill(Color.accentColor)
            .frame(width: 7, height: 7)
            .accessibilityLabel(Text(label))
    }
}

/// One selectable row for section lists and the sidebar panel, including optional leading content and chevron.
struct SectionSelectionRow<Label: View, Icon: View>: View {
    let isSelected: Bool
    let isListRow: Bool
    let showsChevron: Bool
    let action: () -> Void
    let icon: Icon
    let label: Label

    init(isSelected: Bool, isListRow: Bool = true, showsChevron: Bool = true,
         action: @escaping () -> Void, @ViewBuilder icon: () -> Icon, @ViewBuilder label: () -> Label) {
        self.isSelected = isSelected
        self.isListRow = isListRow
        self.showsChevron = showsChevron
        self.action = action
        self.icon = icon()
        self.label = label()
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                icon
                label
                if showsChevron {
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.forward")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .accessibilityHidden(true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .sidebarRowPadding()
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(isSelected ? Color.accentColor : .primary)
        .sidebarRow(isSelected: isSelected, isListRow: isListRow)
    }
}

extension SectionSelectionRow where Icon == EmptyView {
    init<Item: Hashable>(item: Item, selection: Binding<Item?>, @ViewBuilder label: () -> Label) {
        self.init(isSelected: selection.wrappedValue == item,
                  action: { selection.wrappedValue = item }, icon: { EmptyView() }, label: label)
    }
}

// MARK: - Sidebar kit
// Every section list draws with the Chats list's chrome: a plain list on the system
// background, bold section headings, and inset rows with the rounded selection tint.

/// A section list with the Chats list's chrome. Content is rows: `SidebarSectionHeader`s and
/// rows using `sidebarRow(isSelected:)`.
struct SidebarList<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        List {
            content
        }
        .plainSectionList()
        // Rows hug their content instead of the 44pt default minimum.
        .environment(\.defaultMinListRowHeight, 0)
        .scrollContentBackground(.hidden)
        // A List that reaches a trailing bar's safe area stretches its cells underneath it (the Duo's vertical bar), and
        // a swipe slides the whole cell, so an empty stretch came in before the actions (TAL-2399). Stopping a point
        // short keeps the cells beside the bar; the background still fills underneath it.
        .padding(.trailing, besideTrailingBar ? 1 : 0)
        .onGeometryChange(for: Bool.self) { $0.safeAreaInsets.trailing > 0 } action: { besideTrailingBar = $0 }
        .background(Color(.systemBackground))
    }

    @State private var besideTrailingBar = false
}

/// A section heading inside a `SidebarList`, styled like Chats' "Sessions".
struct SidebarSectionHeader<Trailing: View>: View {
    let title: String?
    var topPadding: CGFloat = 16
    var isCompact = false
    var providerID: String? = nil
    /// Makes the heading a button, for a collapsible section.
    var toggle: (() -> Void)?
    @ViewBuilder let trailing: Trailing

    var body: some View {
        Group {
            if let toggle {
                HapticButton(action: toggle) {
                    label.contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                // The button merges its label, which drops the title's header trait.
                .accessibilityAddTraits(.isHeader)
            } else {
                label
            }
        }
        .sessionsScreenListRow()
    }

    private var label: some View {
        HStack(spacing: 10) {
            if let providerID { ProviderIconView(providerID: providerID, label: title ?? providerID) }
            if let title {
                Text(title)
                    .font(isCompact ? .footnote.weight(.semibold) : .title3.bold())
                    .foregroundStyle(isCompact ? Color.secondary : .primary)
                    .textCase(nil)
                    .accessibilityAddTraits(.isHeader)
            }
            Spacer()
            trailing
        }
        .frame(minHeight: isCompact && toggle != nil ? 24 : 0)
        .padding(.horizontal, 24)
        .padding(.top, isCompact ? 16 : topPadding)
        .padding(.bottom, isCompact ? 4 : 8)
    }
}

extension SidebarSectionHeader where Trailing == EmptyView {
    init(_ title: String) {
        self.init(title: title) { EmptyView() }
    }
}

/// A collapsible section of a `SidebarList`: a `SidebarSectionHeader` with the Chats disclosure
/// chevron, and its rows while open. Open state is device-local and stored under `storageKey`.
struct SidebarDisclosureSection<Trailing: View, Content: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage private var isExpanded: Bool
    let title: String
    let trailing: Trailing
    let content: Content

    init(
        _ title: String,
        storageKey: String,
        @ViewBuilder trailing: () -> Trailing,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        _isExpanded = AppStorage(wrappedValue: true, storageKey)
        self.trailing = trailing()
        self.content = content()
    }

    var body: some View {
        SidebarSectionHeader(title: title, toggle: toggle) {
            trailing
            SidebarDisclosureChevron(isExpanded: isExpanded)
        }
        .accessibilityValue(isExpanded ? Text("Expanded") : Text("Collapsed"))

        if isExpanded {
            content
        }
    }

    private func toggle() {
        withAnimation(SessionListMotion.disclosureAnimation(reduceMotion: reduceMotion)) {
            isExpanded.toggle()
        }
    }
}

extension SidebarDisclosureSection where Trailing == EmptyView {
    init(_ title: String, storageKey: String, @ViewBuilder content: () -> Content) {
        self.init(title, storageKey: storageKey, trailing: { EmptyView() }, content: content)
    }
}

extension View {

    /// A `SidebarList` row's content padding, for rows with and without an action.
    func sidebarRowPadding() -> some View {
        padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(minHeight: 44)
    }

    /// A `SidebarList` row's List insets, hidden separator and background.
    func sidebarListRow() -> some View {
        modifier(SidebarListRow())
    }

    /// The shared selection chrome and VoiceOver trait, with optional List-specific insets. A row with swipe actions
    /// passes `revealsSwipe` to show the same shape in grey while it slides open (TAL-2399).
    @ViewBuilder
    func sidebarRow(isSelected: Bool, isListRow: Bool = true, revealsSwipe: Bool = false) -> some View {
        let row = modifier(SidebarRowHighlight(isSelected: isSelected, revealsSwipe: revealsSwipe))
            .accessibilityAddTraits(isSelected ? .isSelected : [])
        if isListRow {
            row.sidebarListRow()
        } else {
            row
        }
    }
}

/// A sidebar row's List traits. A swipe slides the whole List cell, while every layout (a column or drawer sliding in, a
/// bar or inset, rotation) leaves the cell at its List's leading edge. So the row is swiped exactly while its cell sits
/// off that edge, read fresh whenever the cell moves rather than against an earlier layout (TAL-2559).
private struct SidebarListRow: ViewModifier {
    @State private var cell = SidebarCellProbes()
    @State private var isSwiped = false

    func body(content: Content) -> some View {
        content
            .environment(\.sidebarRowIsSwiped, isSwiped)
            .sessionsScreenListRow(
                insets: EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 12),
                background: Color(.systemBackground)
                    .background(SidebarCellProbe(probes: cell))
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { _ in
                        isSwiped = abs(cell.slide) > 0.5
                    }
            )
    }
}

/// How far a row's List cell sits from its collection view's leading edge. SwiftUI cannot measure it: a List cell lies
/// outside every coordinate space but the global one, which also moves with the column or drawer around the List. The
/// List can host a row's background more than once (sizing, reuse), so each host gets its own probe view.
@MainActor
private final class SidebarCellProbes {
    private let views = NSHashTable<UIView>.weakObjects()

    func add(_ view: UIView) { views.add(view) }

    var slide: CGFloat {
        for view in views.allObjects where view.window != nil {
            let list = sequence(first: view.superview, next: { $0?.superview }).first { $0 is UICollectionView }
            if let list = list as? UIView { return view.convert(view.bounds, to: list).minX }
        }
        return 0
    }
}

private struct SidebarCellProbe: UIViewRepresentable {
    let probes: SidebarCellProbes

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        probes.add(view)
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {}
}

extension EnvironmentValues {
    /// Whether the enclosing `sidebarListRow()` cell is sliding open.
    @Entry var sidebarRowIsSwiped = false
    /// The selected row's fill: the accent in the app's sidebar, grey in the Settings column (TAL-2847 mock).
    @Entry var sidebarSelectionFill: Color = Color.accentColor.opacity(0.12)
}

/// The sidebar's selection shape. A swiped row shows it in grey, since the system's own swipe shape cannot take the
/// selection's corners and insets.
private struct SidebarRowHighlight: ViewModifier {
    @Environment(\.sidebarRowIsSwiped) private var isSwiped
    @Environment(\.sidebarSelectionFill) private var selectionFill
    let isSelected: Bool
    let revealsSwipe: Bool

    func body(content: Content) -> some View {
        content.background(fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private var fill: Color {
        if isSelected { return selectionFill }
        return revealsSwipe && isSwiped ? Color(.secondarySystemFill) : .clear
    }
}
