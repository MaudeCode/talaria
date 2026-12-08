import SwiftUI
import TalariaKit

extension EnvironmentValues {
    /// The server display preference; a missing field on older servers keeps reasoning visible.
    @Entry var chatShowsReasoning = true
}

struct ReasoningBlockView: View {
    let text: String
    let titles: [String]
    let isActive: Bool

    @Environment(\.chatShowsReasoning) private var showsReasoning
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(ChatTranscriptDisplaySettings.thinkingCardsStartExpandedKey) private var startsExpanded = false
    @ChatRetainedState("reasoning-expansion") private var userToggledExpansion: Bool? = nil

    /// `sharesStateAcrossRows`: `stateID` is the server's segment name, so the reader's choice follows a live card to
    /// its settled row (TAL-1176).
    init(text: String, titles: [String] = [], isActive: Bool = false, stateID: String = "reasoning", sharesStateAcrossRows: Bool = false) {
        _userToggledExpansion = ChatRetainedState(wrappedValue: nil, "reasoning-expansion:\(stateID)", acrossRows: sharesStateAcrossRows)
        self.text = text
        self.titles = titles
        self.isActive = isActive
    }

    private var isExpanded: Bool {
        ChatTranscriptDisplaySettings.isCardExpanded(
            userToggled: userToggledExpansion,
            startsExpanded: startsExpanded
        )
    }

    var body: some View {
        if showsReasoning, let trimmedText {
            VStack(alignment: .leading, spacing: isExpanded ? 6 : 0) {
                TranscriptDisclosureRow(
                    isExpanded: Binding(get: { isExpanded }, set: { userToggledExpansion = $0 }),
                    accessibilityLabel: ReasoningTitleRotation.accessibilityLabel(titles: normalizedTitles, isActive: isActive),
                    identifier: "reasoning-block"
                ) {
                    Image("LucideBrain")
                        .resizable()
                        .scaledToFit()
                        .foregroundStyle(.secondary)
                        .frame(width: 16, height: 16)

                    RotatingActivityTitle(
                        fallback: ReasoningTitleRotation.fallbackTitle(isActive: isActive),
                        titles: normalizedTitles,
                        isActive: isActive
                    )
                        .font(AppFont.callout())
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                if isExpanded {
                    MarkdownRenderer(content: trimmedText)
                        .font(AppFont.caption())
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.leading, 24)
                        .transition(ChatMotion.disclosureTransition(reduceMotion: reduceMotion))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var trimmedText: String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private var normalizedTitles: [String] {
        ReasoningTitleMetadata.normalize(titles)
    }

}
