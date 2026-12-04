import SwiftUI
import TalariaKit

/// One pending update's summary (TAL-759): the server summarizes its own last check of the target, from the release
/// notes it installs on Stable, and returns display-ready sections.
@MainActor
@Observable
final class UpdateSummaryModel {
    enum Phase: Equatable {
        case loading
        case loaded(UpdatesSummaryResponse)
        case failed
    }

    let target: UpdateTarget
    private(set) var phase: Phase = .loading
    @ObservationIgnored private let client: APIClient

    init(target: UpdateTarget, client: APIClient) {
        self.target = target
        self.client = client
    }

    func load() async {
        phase = .loading
        do {
            phase = try await .loaded(client.updatesSummary(target: target))
        } catch {
            phase = .failed
        }
    }
}

/// TAL-2847: what a Versions row says about one component: its installed version, then the server's update state in
/// words and tone, or that it is up to date. An update the server can apply is available; one it cannot is on the
/// server, as Check's result words it (`ForcedCheckOutcome`).
struct ComponentUpdateLine: Equatable {
    let version: String?
    let status: String?
    let tone: Color
    let isUpToDate: Bool

    init(version: String?, info: UpdateTargetInfo?) {
        self.version = version
        isUpToDate = info?.state == "up_to_date"
        if info?.canApply == true {
            let behind = info?.behind ?? 0
            status = info?.targetVersion.map { String(localized: "\($0) available") }
                ?? (behind > 0 ? String(localized: "\(behind) commits behind") : String(localized: "Update available"))
            tone = .accentColor
            return
        }
        switch info?.state {
        case "release_ready", "commits_behind", "finish", "manual", "local_changes":
            (status, tone) = (String(localized: "Update on the server"), .orange)
        case "check_failed":
            (status, tone) = (String(localized: "Couldn't check for updates"), .orange)
        case "off":
            (status, tone) = (String(localized: "Update checks are off"), .secondary)
        default:
            (status, tone) = (nil, .secondary)
        }
    }

    /// The whole second line, as the row reads it.
    var text: String { [version, status].compactMap { $0 }.joined(separator: " · ") }
}

/// TAL-2847: one installed component on Settings › System, built the same way for Talaria Web and Hermes Agent: its
/// tile and name, the version line, What's new (the server's summary, inline), the component's other actions and Update.
struct SystemComponentRow<Actions: View>: View {
    struct Update {
        let isLoading: Bool
        let perform: () -> Void
    }

    let target: UpdateTarget
    let line: ComponentUpdateLine
    let info: UpdateTargetInfo?
    /// A note the row's state needs under the version line, such as an apply the server refused.
    let note: (text: String, tone: Color)?
    let update: Update?
    let isUpdateDisabled: Bool
    let server: URL
    let actions: Actions
    @State private var showsSummary = false

    init(target: UpdateTarget, line: ComponentUpdateLine, info: UpdateTargetInfo?, note: (text: String, tone: Color)? = nil,
         update: Update? = nil, isUpdateDisabled: Bool = false, server: URL, @ViewBuilder actions: () -> Actions) {
        self.target = target
        self.line = line
        self.info = info
        self.note = note
        self.update = update
        self.isUpdateDisabled = isUpdateDisabled
        self.server = server
        self.actions = actions()
    }

    var body: some View {
        SettingsItemRow(title: target.displayName, subtitle: line.version, subtitleStatus: line.status, subtitleStatusTone: line.tone,
                        detail: note?.text, detailTone: note?.tone ?? .secondary, detailLineLimit: nil,
                        accessibilityIdentifier: target.settingsEntry.id, containsActions: true) {
            SettingsIconTile(target.tile)
        } badges: {
            if info?.offersSummary == true {
                let version = info?.targetVersion ?? target.displayName
                SettingsButton(String(localized: "What's new in \(version)"), systemImage: "sparkles", style: .bare,
                               tint: .accentColor, identifier: id("whats-new")) {
                    showsSummary.toggle()
                }
                .accessibilityValue(showsSummary ? Text("Expanded") : Text("Collapsed"))
            }
            actions
            if let update {
                SettingsButton(updateTitle, systemImage: "arrow.down", isLoading: update.isLoading, style: .prominent, tint: .accentColor,
                               identifier: id("update"), action: update.perform)
                    .disabled(isUpdateDisabled)
            } else if line.isUpToDate {
                SettingsStatusPill(label: String(localized: "Up to date"), tint: .green, systemImage: "checkmark")
            }
        }
        if showsSummary, info?.offersSummary == true {
            UpdateSummaryExpansion(target: target, client: APIClient(baseURL: server), releaseTag: info?.distinctLatestReleaseTag)
        }
    }

    private var updateTitle: String {
        info?.targetVersion.map { String(localized: "Update to \($0)") } ?? String(localized: "Update \(target.displayName)")
    }

    private func id(_ suffix: String) -> String { "\(target.settingsEntry.id)-\(suffix)" }
}

/// The What's new expansion under a Versions row: the range and release it covers, the server's sections, progress
/// while it writes them, and Retry on failure.
struct UpdateSummaryExpansion: View {
    @State private var model: UpdateSummaryModel
    let releaseTag: String?
    /// Lines the summary up with its row's title: the icon tile and the gap after it.
    @ScaledMetric(relativeTo: .body) private var titleInset: CGFloat = 40

    init(target: UpdateTarget, client: APIClient, releaseTag: String?) {
        _model = State(initialValue: UpdateSummaryModel(target: target, client: client))
        self.releaseTag = releaseTag
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            switch model.phase {
            case .loading:
                HStack(spacing: 8) {
                    ProgressView()
                    Text("Summarizing what's new…")
                        .foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
            case .failed:
                HStack(spacing: 8) {
                    Label("Couldn't summarize what's new.", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.secondary)
                    Spacer(minLength: 0)
                    SettingsButton(String(localized: "Retry"), systemImage: "arrow.clockwise", style: .bare) {
                        Task { await model.load() }
                    }
                }
            case let .loaded(summary):
                // The range the server summarized, which a check from another device may have moved on from, and the
                // newest release when it is not the one this update installs (TAL-1135).
                let context = [versionRange(summary.currentVersion, summary.targetVersion), releaseTag].compactMap { $0 }
                if !context.isEmpty {
                    Text(context.joined(separator: " · "))
                        .foregroundStyle(.secondary)
                }
                ForEach(summary.summarySections, id: \.self) { section in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(section.title)
                            .font(AppFont.subheadline(weight: .semibold))
                            .accessibilityAddTraits(.isHeader)
                        ForEach(section.items, id: \.self) { item in
                            Text(item)
                        }
                    }
                }
            }
        }
        .font(AppFont.subheadline())
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, titleInset)
        .padding(.bottom, 8)
        .environment(\.settingsIndexPage, nil)
        .task { await model.load() }
    }
}

/// TAL-2847: the Versions header: the connection to the server and when it last checked, with Check at its right.
struct SystemVersionsHeader: View {
    let connection: String
    let tone: Color
    let checkedAt: Date?
    let isChecking: Bool
    let isCheckDisabled: Bool
    let check: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            StateDot(tint: tone)
            // Ticks once a minute so "checked 2 minutes ago" stays true while the page is open.
            TimelineView(.periodic(from: .now, by: 60)) { context in
                Text(line(now: context.date))
                    .font(AppFont.footnote())
                    .foregroundStyle(.secondary)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("system-versions-connection")
            }
            Spacer(minLength: 8)
            SettingsButton(SettingsIndex.systemCheckNow.title, systemImage: "arrow.clockwise", isLoading: isChecking, style: .bare,
                           tint: .accentColor, identifier: SettingsIndex.systemCheckNow.id, action: check)
                .disabled(isCheckDisabled)
        }
        .padding(.leading, 24)
        .padding(.trailing, 12)
        .padding(.top, 16)
        .sessionsScreenListRow()
    }

    private func line(now: Date) -> String {
        guard let checkedAt else { return connection }
        let relative = min(checkedAt, now).formatted(.relative(presentation: .named))
        return String(localized: "\(connection) · checked \(relative)")
    }
}

extension UpdateTarget {
    /// The product an update installs, as the Versions rows and the Updating sheet name it.
    var displayName: String {
        self == .webui ? String(localized: "Talaria Web") : String(localized: "Hermes Agent")
    }

    /// The Versions row's tile, as the approved mock draws it: the Talaria mark for Talaria Web, Lucide's bot for Hermes Agent.
    var tile: SettingsIconTile.Glyph {
        self == .webui ? .asset(AssistantActivitySummary.talariaMarkIcon) : .asset("LucideBot")
    }

    /// The Settings index entry that owns this component's row and its controls.
    var settingsEntry: SettingsIndex {
        self == .webui ? .systemTalariaWeb : .systemHermesAgent
    }
}

/// "installed → target" when both are known.
func versionRange(_ current: String?, _ target: String?) -> String? {
    guard let current, let target else { return nil }
    return "\(current) → \(target)"
}
