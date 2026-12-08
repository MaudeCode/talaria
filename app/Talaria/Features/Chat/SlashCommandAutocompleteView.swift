import SwiftUI
import TalariaKit

struct SlashCommandAutocompleteView: View {
    private let rowHeight: CGFloat = 48
    private let emptyPanelHeight: CGFloat = 64
    private let maxPanelHeight: CGFloat = 280

    let query: String
    let selectedModelID: String?
    let modelGroups: [ModelCatalogGroup]
    let workspaceRoots: [WorkspaceRoot]
    let workspaceSuggestions: [String]
    let personalitySuggestions: [String]
    let skillSuggestions: [SkillSlashSuggestion]
    let agentCommands: [AgentCommand]
    let selectedReasoningEffort: String?
    let onSelectCommand: (SlashCommand) -> Void
    let onSelectSkillCommand: (SkillSlashSuggestion) -> Void
    let onSelectAgentCommand: (AgentSlashCommandSuggestion) -> Void
    let onSelectSkillSubArg: (SkillSlashSuggestion) -> Void
    let onSelectSubArg: (String) -> Void
    let onDismiss: () -> Void

    private var parsed: ParsedSlashQuery {
        ParsedSlashQuery(query: query, catalog: agentCommands)
    }

    var body: some View {
        VStack(spacing: 0) {
            if parsed.isSubArgMode, let command = parsed.command {
                subArgList(for: command)
            } else {
                commandList
            }
        }
        .adaptiveGlass(
            .regular,
            fallbackMaterial: .ultraThinMaterial,
            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .shadow(color: Color.black.opacity(0.15), radius: 12, y: 4)
        .frame(height: panelHeight)
    }

    private var panelHeight: CGFloat {
        let rowCount = visibleRowCount
        guard rowCount > 0 else { return emptyPanelHeight }
        return min(maxPanelHeight, CGFloat(rowCount) * rowHeight)
    }

    private var visibleRowCount: Int {
        if parsed.isSubArgMode, let command = parsed.command {
            if command.subArgs == .skills {
                return filteredSkillSubArgSuggestions.count
            }
            return filteredSubArgs(for: command).count
        }

        return SlashCommandCatalog.matching(parsed.commandName, in: agentCommands).count +
            filteredSkillSuggestions.count +
            filteredAgentCommandSuggestions.count
    }

    private var commandList: some View {
        let commands = SlashCommandCatalog.matching(parsed.commandName, in: agentCommands)
        let skills = filteredSkillSuggestions
        let agentCommands = filteredAgentCommandSuggestions
        return autocompleteList(
            isEmpty: commands.isEmpty && skills.isEmpty && agentCommands.isEmpty,
            empty: Text("No commands or skills match \"\(parsed.commandName)\"")
        ) {
            ForEach(Array(commands.enumerated()), id: \.element.id) { index, command in
                AutocompleteRow(title: "/\(command.name)", monospaced: true, argHint: command.argHint, detail: command.description) {
                    onSelectCommand(command)
                }

                if index < commands.count - 1 || !skills.isEmpty || !agentCommands.isEmpty {
                    rowDivider
                }
            }

            ForEach(Array(skills.enumerated()), id: \.element.id) { index, skill in
                AutocompleteRow(
                    icon: "bolt.fill",
                    title: "/\(skill.slashName)",
                    monospaced: true,
                    category: skill.category,
                    detail: skill.description ?? String(localized: "Skill")
                ) {
                    onSelectSkillCommand(skill)
                }

                if index < skills.count - 1 || !agentCommands.isEmpty {
                    rowDivider
                }
            }

            ForEach(Array(agentCommands.enumerated()), id: \.element.id) { index, command in
                AutocompleteRow(title: "/\(command.name)", monospaced: true, argHint: command.argHint, detail: command.description) {
                    onSelectAgentCommand(command)
                }

                if index < agentCommands.count - 1 {
                    rowDivider
                }
            }
        }
    }

    private var rowDivider: some View {
        Divider()
            .padding(.horizontal, 16)
    }

    /// The panel's rows in a scroll view, or `empty` when nothing matches.
    @ViewBuilder
    private func autocompleteList<Rows: View>(isEmpty: Bool, empty: Text, @ViewBuilder rows: () -> Rows) -> some View {
        if isEmpty {
            empty
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .padding(.vertical, 20)
                .frame(maxWidth: .infinity)
        } else {
            ScrollView(showsIndicators: false) {
                LazyVStack(spacing: 0) {
                    rows()
                }
            }
        }
    }

    @ViewBuilder
    private func subArgList(for command: SlashCommand) -> some View {
        if command.subArgs == .skills {
            skillSubArgList
        } else {
            standardSubArgList(for: command)
        }
    }

    private var skillSubArgList: some View {
        let filtered = filteredSkillSubArgSuggestions
        return autocompleteList(isEmpty: filtered.isEmpty, empty: Text("No matches for \"\(skillSubArgQuery)\"")) {
            ForEach(Array(filtered.enumerated()), id: \.element.id) { index, skill in
                AutocompleteRow(title: skill.name, category: skill.category, detail: skill.description ?? String(localized: "Skill")) {
                    onSelectSkillSubArg(skill)
                }

                if index < filtered.count - 1 {
                    rowDivider
                }
            }
        }
    }

    private func standardSubArgList(for command: SlashCommand) -> some View {
        let filtered = filteredSubArgs(for: command)
        return autocompleteList(isEmpty: filtered.isEmpty, empty: Text("No matches for \"\(parsed.argQuery)\"")) {
            ForEach(Array(filtered.enumerated()), id: \.offset) { index, item in
                AutocompleteRow(
                    title: subArgDisplayText(item, for: command),
                    weight: .regular,
                    isSelected: (command.subArgs == .models && item == selectedModelID)
                        || (command.subArgs == .reasoningLevels && item == selectedReasoningEffort)
                ) {
                    onSelectSubArg(item)
                }

                if index < filtered.count - 1 {
                    rowDivider
                }
            }
        }
    }

    private func subArgs(for command: SlashCommand) -> [String] {
        switch command.subArgs {
        case .models:
            let allModels = modelGroups.flatMap(\.models).map(\.id)
            // Deduplicate while preserving order
            var seen = Set<String>()
            return allModels.filter { seen.insert($0).inserted }
        case .workspaces:
            let roots = workspaceRoots.compactMap(\.path)
            let suggestions = workspaceSuggestions
            var seen = Set<String>()
            return (roots + suggestions).filter { seen.insert($0).inserted }
        case .reasoningLevels:
            return SlashCommandCatalog.reasoningLevels
        case .personalities:
            return personalitySuggestions
        case .skills:
            return skillSuggestions.map(\.slashName)
        case .goalActions:
            return SlashCommandCatalog.goalActions
        case .none:
            return []
        }
    }

    private func subArgDisplayText(_ item: String, for command: SlashCommand) -> String {
        command.subArgs == .goalActions ? "/\(command.name) \(item)" : item
    }

    private func filteredSubArgs(for command: SlashCommand) -> [String] {
        subArgs(for: command).filter {
            parsed.argQuery.isEmpty || $0.lowercased().hasPrefix(parsed.argQuery.lowercased())
        }
    }

    private var filteredSkillSuggestions: [SkillSlashSuggestion] {
        guard !parsed.isSubArgMode else { return [] }
        return SlashSkillFormatter.matching(parsed.commandName, in: skillSuggestions)
    }

    private var filteredAgentCommandSuggestions: [AgentSlashCommandSuggestion] {
        guard !parsed.isSubArgMode else { return [] }
        let builtinNames = SlashCommandCatalog.matching(parsed.commandName, in: agentCommands)
            .map { $0.name.lowercased() }
        let skillNames = filteredSkillSuggestions.map { $0.slashName.lowercased() }
        return AgentSlashCommandSuggestion.matching(
            parsed.commandName,
            in: agentCommands,
            excluding: Set(builtinNames + skillNames)
        )
    }

    private var skillSubArgQuery: String {
        SlashSkillFormatter.skillQuery(from: parsed.argQuery)
    }

    private var filteredSkillSubArgSuggestions: [SkillSlashSuggestion] {
        SlashSkillFormatter.matching(skillSubArgQuery, in: skillSuggestions)
    }
}

/// One autocomplete row: an optional leading icon, the title, an argument hint or category, the detail, and a
/// checkmark on the selected choice.
private struct AutocompleteRow: View {
    var icon: String?
    let title: String
    var monospaced = false
    var weight: Font.Weight = .semibold
    var argHint: String?
    var category: String?
    var detail: String?
    var isSelected = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                if let icon {
                    Image(systemName: icon)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(Color.accentColor)
                        .frame(width: 12)
                        .accessibilityHidden(true)
                }

                Text(title)
                    .font(.system(size: 15, weight: weight, design: monospaced ? .monospaced : .default))
                    .foregroundStyle(.primary)
                    .lineLimit(1)

                if let argHint {
                    Text(argHint)
                        .font(.system(size: 13, weight: .regular, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                if let category {
                    Text(category)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 0)

                if let detail {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                if isSelected {
                    Image(systemName: "checkmark")
                        .font(.caption)
                        .foregroundStyle(Color.accentColor)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
