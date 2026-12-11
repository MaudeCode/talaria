import Foundation

/// The labels, storage owners and destinations used by Settings rows and root search.
public enum SettingsIndex: String, CaseIterable, Identifiable, Sendable {
    case appearanceTheme = "settings-appearance-theme"
    case appearanceAccentColor = "settings-appearance-accent-color"
    case appearanceCustom = "settings-appearance-custom"
    case appearanceTintNewChatSend = "settings-appearance-tint-new-chat-send"
    case appearanceAppIcon = "settings-appearance-app-icon"
    case chatSendWhileResponding = "settings-chat-send-while-responding"
    case chatSendWith = "settings-chat-send-with"
    case chatWorkspace = "settings-chat-workspace"
    case chatProfile = "settings-chat-profile"
    case chatGitBranch = "settings-chat-git-branch"
    case chatContextUsage = "settings-chat-context-usage"
    case chatTalkMode = "settings-chat-talk-mode"
    case chatThinkingTools = "settings-chat-thinking-tools"
    case chatExpandThinkingByDefault = "settings-chat-expand-thinking-by-default"
    case chatExpandToolsByDefault = "settings-chat-expand-tools-by-default"
    case chatStreamedTextAnimation = "settings-chat-streamed-text-animation"
    case chatResponseTimestamps = "settings-chat-response-timestamps"
    case chatResponseSpeed = "settings-chat-response-speed"
    case chatTokenUsage = "settings-chat-token-usage"
    case chatWrapCodeBlockLines = "settings-chat-wrap-code-block-lines"
    case chatToolCalls = "settings-chat-tool-calls"
    case toolCallsFormattedResults = "settings-tool-calls-formatted-results"
    case toolCallsMedia = "settings-tool-calls-media"
    case toolCallsOutcomes = "settings-tool-calls-outcomes"
    case toolCallsMergeRepeated = "settings-tool-calls-merge-repeated"
    case toolCallsLiveProgress = "settings-tool-calls-live-progress"
    case toolCallsShowLookups = "settings-tool-calls-show-lookups"
    case toolCallsStatusCurrentAction = "settings-tool-calls-status-current-action"
    case toolCallsTurnSummary = "settings-tool-calls-turn-summary"
    case toolCallsExplainApprovals = "settings-tool-calls-explain-approvals"
    case chatScrollButtonSide = "settings-chat-scroll-button-side"
    case chatRightToLeftChatLayout = "settings-chat-right-to-left-chat-layout"
    case chatFilesButton = "settings-chat-files-button"
    case chatOpensAgentFileAutomatically = "settings-chat-open-the-agent-s-file-automatically"
    case chatGitActions = "settings-chat-git-actions"
    case navigationTasks = "settings-navigation-section-tasks"
    case navigationKanban = "settings-navigation-section-kanban"
    case navigationSkills = "settings-navigation-section-skills"
    case navigationMemory = "settings-navigation-section-memory"
    case navigationInsights = "settings-navigation-section-insights"
    case navigationFeedbackButton = "settings-sidebar-feedback-toggle"
    case navigationCronSessions = "settings-navigation-cron-sessions"
    case navigationWebhookSessions = "settings-navigation-webhook-sessions"
    case navigationCLISessions = "settings-navigation-cli-sessions"
    case navigationClaudeCodeSessions = "settings-navigation-claude-code-sessions"
    case navigationSubagentSessions = "settings-navigation-subagent-sessions"
    case navigationSidebarQuotas = "settings-navigation-sidebar-quotas"
    case navigationProviderIcons = "settings-navigation-provider-icons"
    case navigationQuotaPercentage = "settings-navigation-quota-percentage"
    case navigationQuotaRefresh = "settings-navigation-quota-refresh"
    case notificationsPushNotifications = "settings-notifications-push-notifications"
    case notificationsHapticFeedback = "settings-notifications-haptic-feedback"
    case notificationsResponseCompleteAlerts = "settings-notifications-response-complete-alerts"
    case notificationsApprovalAndQuestionAlerts = "settings-notifications-approval-and-question-alerts"
    case notificationsBackgroundAlerts = "settings-notifications-background-alerts"
    case notificationsSessionAlertSounds = "settings-notifications-session-alert-sounds"
    case notificationsUpdateAvailable = "settings-notifications-update-available"
    case notificationsTestNotification = "settings-notifications-test-notification"
    case notificationsProviderQuotaAlerts = "settings-notifications-provider-quota-alerts"
    case notificationsWarningAlerts = "settings-notifications-warning-alerts"
    case notificationsCriticalAlerts = "settings-notifications-critical-alerts"
    case notificationsTimeSensitive = "settings-notifications-time-sensitive"
    case speechDictationProvider = "settings-speech-dictation-provider"
    case speechAssistantEngine = "settings-speech-assistant-engine"
    case speechAssistantKey = "settings-speech-assistant-key"
    case speechAssistantVoice = "settings-speech-assistant-voice"
    case speechAssistantModel = "settings-speech-assistant-model"
    case speechTalkThinkingSound = "settings-speech-talk-thinking-sound"
    case modelsDefaultModel = "settings-models-default-model"
    case modelsDefaultReasoning = "settings-models-default-reasoning"
    case modelsShowThinking = "settings-models-show-thinking"
    case modelsAuxiliaryModels = "settings-models-auxiliary-models"
    case modelsFallbackModels = "settings-fallback-model"
    case modelsMaxTokens = "settings-chat-max-tokens"
    case modelsPrepareCompressionAhead = "settings-chat-compression-ahead"
    case systemNameNewChats = "settings-chat-title-timing"
    case systemRefreshTitlesEvery = "settings-chat-title-refresh"
    case systemActivityCallDetails = "settings-system-activity-call-details"
    case systemScreen = "settings-system-screen"
    case systemSendFeedback = "settings-system-send-feedback"
    case systemFeedbackOnScreenshot = "settings-system-feedback-on-screenshot"
    case providersManageProviders = "settings-providers-providers"
    case toolsXSearchProvider = "settings-tools-x-search-provider"
    case toolsAgentApprovals = "settings-tools-agent-approvals"
    case profilesList = "settings-profile-row-"
    case profilesNewProfile = "settings-profiles-new-profile"
    case workspacesAddWorkspace = "settings-workspaces-add-workspace"
    case systemCheckForUpdates = "settings-system-check-updates"
    case systemApplyWebUpdatesAutomatically = "settings-system-auto-apply"
    case systemContinueInterruptedChats = "settings-system-continue-interrupted"
    case systemSummarizeUpdates = "settings-system-summarize"
    case systemWebChannel = "settings-system-web-channel"
    case systemAgentChannel = "settings-system-agent-channel"
    case systemIgnoreAgentUpdates = "settings-system-ignore-agent"
    case systemTalariaWeb = "settings-system-talaria-web"
    case systemCheckNow = "settings-system-check-for-updates-system"
    case systemHermesAgent = "settings-system-hermes-agent"
    case systemAgentBackup = "settings-system-agent-backup"
    case systemAgentRestore = "settings-system-agent-restore"
    case logsFile = "settings-logs-file"
    case logsLines = "settings-logs-lines"
    case logsLogText = "settings-logs-text"
    case logsShare = "settings-logs-share"
    case serversList = "settings-servers-account-"
    case serversAddServer = "settings-servers-add-server"
    case serversConnectionHeaders = "settings-servers-connection-headers"
    case serversSignOutOfThisServer = "settings-servers-sign-out-of-this-server"
    case liveActivitiesAndWidgetsDisplay = "settings-liveActivitiesAndWidgets-display"
    case liveActivitiesAndWidgetsLiveActivityExcerpts = "settings-liveActivitiesAndWidgets-live-activity-excerpts"
    case liveActivitiesAndWidgetsCurrentCall = "settings-liveActivitiesAndWidgets-current-call"
    case liveActivitiesAndWidgetsProviderQuotas = "settings-liveActivitiesAndWidgets-provider-quotas"
    case siriAndShortcutsOpenTalariaSettings = "settings-siriAndShortcuts-open-talaria-settings"
    case dataAndStorageClearOfflineCache = "settings-dataAndStorage-clear-offline-cache"
    case dataAndStorageAppLock = "settings-app-lock"
    case aboutVersion = "settings-about-version"
    case aboutBuild = "settings-about-build"
    case aboutWhatsNew = "settings-whats-new"
    case aboutSendFeedback = "settings-send-feedback"
    case aboutPrivacyPolicy = "settings-about-privacy-policy"
    case aboutSupport = "settings-about-support"
    case aboutAcknowledgements = "settings-about-acknowledgements"
    case developerStreamingLab = "settings-developer-streaming-lab"
    case sidebarQuotasDetail = "settings-sidebarQuotas-detail"
    case sidebarQuotasProviderIcon = "settings-sidebarQuotas-provider-icon"
    case sidebarQuotasQuotaRail = "settings-sidebarQuotas-quota-rail"
    case sidebarQuotasPaceMarker = "settings-sidebarQuotas-pace-marker"
    case sidebarQuotasColorByState = "settings-sidebarQuotas-color-by-state"
    case widgetColor = "settings-widget-color"
    case widgetCustomColor = "settings-widget-custom-color"
    case widgetWeight = "settings-widget-weight"
    case widgetAutomaticColor = "settings-widget-automatic-color"
    case widgetShowPaceMarker = "settings-widget-show-pace-marker"
    case widgetProviderIcon = "settings-widget-provider-icon"
    case widgetIconStyle = "settings-widget-icon-style"
    case widgetStatus = "settings-widget-status"
    case widgetReset = "settings-widget-reset"
    case widgetLockScreenProviderIcon = "settings-widget-provider-icon-lock-screen"
    case widgetResetTime = "settings-widget-reset-time"
    case widgetQuotaWindow = "settings-widget-quota-window"
    case widgetPaceFooter = "settings-widget-pace-footer"
    case widgetTrackColor = "settings-widget-track-color"
    case widgetCustomTrackColor = "settings-widget-custom-track-color"
    case widgetTrackOpacity = "settings-widget-track-opacity"
    case widgetBackground = "settings-widget-background"
    case widgetCustomBackgroundColor = "settings-widget-custom-background-color"
    case widgetBackgroundOpacity = "settings-widget-background-opacity"
    case widgetTap = "settings-widget-tap"
    case widgetHealthy = "settings-widget-healthy"
    case widgetWarning = "settings-widget-warning"
    case widgetCritical = "settings-widget-critical"
    case widgetStale = "settings-widget-stale"
    case widgetUnavailable = "settings-widget-unavailable"
    case providersOverPaceAt = "settings-providers-over-pace-at"
    case providersWarningBurnRate = "settings-providers-warning-burn-rate"
    case providersCriticalBurnRate = "settings-providers-critical-burn-rate"
    case providersProjectionAfter = "settings-providers-projection-after"
    case providersWarningAt = "settings-providers-warning-at"
    case providersCriticalAt = "settings-providers-critical-at"
    case userProfileSessionsAvatar = "settings-userProfile-sessions-avatar"
    case userProfileDisplayName = "settings-userProfile-display-name"
    case userProfileInitials = "settings-userProfile-initials"
    case appleAccountContinueWithApple = "settings-sign-in-with-apple"
    case appleAccountSyncServersSettings = "settings-icloud-sync-toggle"
    case appleAccountICloudSync = "settings-icloud-sync-status"
    case appleAccountSyncNow = "settings-appleAccount-sync-now"

    case widgetCustomHealthyColor = "settings-widget-custom-healthy-color"
    case widgetCustomWarningColor = "settings-widget-custom-warning-color"
    case widgetCustomCriticalColor = "settings-widget-custom-critical-color"
    case widgetCustomStaleColor = "settings-widget-custom-stale-color"
    case widgetCustomUnavailableColor = "settings-widget-custom-unavailable-color"

    case widgetProfiles = "settings-widget-profiles"
    case widgetProfilesAppDefault = "settings-widget-profiles-app-default"
    case widgetProfilesSaved = "settings-widget-profile-row-"
    case widgetProfilesSaveCurrent = "settings-widget-profiles-save-current"
    case appleAccountRelay = "settings-manage-relay"
    case appleAccountDisconnect = "settings-disconnect-relay"
    case appleAccountDeleteSyncedData = "settings-icloud-sync-delete"

    /// `interface` is the server's `settings.json`: how Talaria looks and behaves, for every client of that server.
    public enum Scope: Sendable { case device, synced, interface, profile, server }

    public var id: String { rawValue }
    public var category: SettingsCategory { definition.category }
    public var categoryTitle: String {
        switch page {
        case .userProfile: String(localized: "User profile")
        case .appleAccount: String(localized: "Apple account")
        default: category.title
        }
    }
    public var section: String { String(localized: definition.section) }
    public var title: String { String(localized: titleResource) }
    public var titleResource: LocalizedStringResource { definition.title }
    public var scope: Scope { definition.scope }
    public var page: SettingsPane {
        switch self {
        case .toolCallsFormattedResults, .toolCallsMedia, .toolCallsOutcomes, .toolCallsMergeRepeated, .toolCallsLiveProgress, .toolCallsShowLookups,
             .toolCallsStatusCurrentAction, .toolCallsTurnSummary, .toolCallsExplainApprovals: .toolCalls
        case .sidebarQuotasDetail, .sidebarQuotasProviderIcon, .sidebarQuotasQuotaRail, .sidebarQuotasPaceMarker, .sidebarQuotasColorByState: .sidebarQuotas
        case .widgetColor, .widgetCustomColor, .widgetWeight, .widgetAutomaticColor, .widgetShowPaceMarker, .widgetProviderIcon, .widgetIconStyle, .widgetStatus, .widgetReset, .widgetLockScreenProviderIcon, .widgetResetTime, .widgetQuotaWindow, .widgetPaceFooter, .widgetTrackColor, .widgetCustomTrackColor, .widgetTrackOpacity, .widgetBackground, .widgetCustomBackgroundColor, .widgetBackgroundOpacity, .widgetTap, .widgetHealthy, .widgetWarning, .widgetCritical, .widgetStale, .widgetUnavailable: .providerQuotaWidget
        case .widgetCustomHealthyColor, .widgetCustomWarningColor, .widgetCustomCriticalColor, .widgetCustomStaleColor, .widgetCustomUnavailableColor: .providerQuotaWidget
        case .widgetProfiles: .providerQuotaWidget
        case .widgetProfilesAppDefault, .widgetProfilesSaved, .widgetProfilesSaveCurrent: .widgetProfiles
        case .appleAccountRelay, .appleAccountDisconnect, .appleAccountDeleteSyncedData: .appleAccount
        case .userProfileSessionsAvatar, .userProfileDisplayName, .userProfileInitials: .userProfile
        case .appleAccountContinueWithApple, .appleAccountSyncServersSettings, .appleAccountICloudSync, .appleAccountSyncNow: .appleAccount
        default: .category(category)
        }
    }

    public func owns(identifier: String) -> Bool {
        if [.profilesList, .serversList, .widgetProfilesSaved].contains(self) { return identifier.hasPrefix(id) }
        if [.systemTalariaWeb, .systemHermesAgent, .modelsFallbackModels, .speechAssistantEngine, .speechAssistantKey, .speechAssistantVoice]
            .contains(self) { return identifier == id || identifier.hasPrefix(id + "-") }
        return identifier == id
    }

    public static func search(_ query: String, locale: Locale = .current) -> [Self] {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return [] }
        return allCases.filter { entry in
            (entry.category != .developer || SettingsCategory.rootCategories.contains(.developer)) &&
            [entry.title, entry.section].contains {
                $0.range(of: query, options: [.caseInsensitive, .diacriticInsensitive], locale: locale) != nil
            }
        }
    }

    public static func row(title: String, page: SettingsPane, section: String?) -> Self? {
        allCases.first { $0.page == page && $0.title == title && (section == nil || $0.section == section) }
    }

    private struct Definition {
        let category: SettingsCategory
        let section: LocalizedStringResource
        let title: LocalizedStringResource
        let scope: Scope
    }

    private var definition: Definition {
        switch self {
        case .appearanceTheme: .init(category: .appearance, section: "Appearance", title: "Theme", scope: .synced)
        case .appearanceAccentColor: .init(category: .appearance, section: "Appearance", title: "Accent color", scope: .synced)
        case .appearanceCustom: .init(category: .appearance, section: "Appearance", title: "Custom", scope: .synced)
        case .appearanceTintNewChatSend: .init(category: .appearance, section: "Appearance", title: "Tint new chat & send", scope: .synced)
        case .appearanceAppIcon: .init(category: .appearance, section: "Appearance", title: "App icon", scope: .device)
        case .chatSendWhileResponding: .init(category: .chats, section: "Composer", title: "Send while responding", scope: .synced)
        case .chatSendWith: .init(category: .chats, section: "Composer", title: "Send with", scope: .synced)
        case .chatWorkspace: .init(category: .chats, section: "Composer", title: "Workspace", scope: .synced)
        case .chatProfile: .init(category: .chats, section: "Composer", title: "Profile", scope: .synced)
        case .chatGitBranch: .init(category: .chats, section: "Composer", title: "Git branch", scope: .synced)
        case .chatContextUsage: .init(category: .chats, section: "Composer", title: "Context usage", scope: .synced)
        case .chatTalkMode: .init(category: .chats, section: "Composer", title: "Talk mode", scope: .synced)
        case .chatThinkingTools: .init(category: .chats, section: "Transcript", title: "Thinking & tools", scope: .synced)
        case .chatExpandThinkingByDefault: .init(category: .chats, section: "Transcript", title: "Expand thinking by default", scope: .synced)
        case .chatExpandToolsByDefault: .init(category: .chats, section: "Transcript", title: "Expand tools by default", scope: .synced)
        case .chatStreamedTextAnimation: .init(category: .chats, section: "Transcript", title: "Streamed text animation", scope: .synced)
        case .chatResponseTimestamps: .init(category: .chats, section: "Response details", title: "Response timestamps", scope: .synced)
        case .chatResponseSpeed: .init(category: .chats, section: "Response details", title: "Response speed", scope: .synced)
        case .chatTokenUsage: .init(category: .chats, section: "Response details", title: "Token usage", scope: .synced)
        case .chatWrapCodeBlockLines: .init(category: .chats, section: "Transcript", title: "Wrap code block lines", scope: .synced)
        case .chatToolCalls: .init(category: .chats, section: "Transcript", title: "Tool calls", scope: .interface)
        case .toolCallsFormattedResults: .init(category: .chats, section: "Tool rows", title: "Formatted results", scope: .interface)
        case .toolCallsMedia: .init(category: .chats, section: "Tool rows", title: "Media in tool rows", scope: .interface)
        case .toolCallsOutcomes: .init(category: .chats, section: "Tool rows", title: "Outcomes", scope: .interface)
        case .toolCallsMergeRepeated: .init(category: .chats, section: "Tool rows", title: "Merge repeated calls", scope: .interface)
        case .toolCallsLiveProgress: .init(category: .chats, section: "Tool rows", title: "Live progress", scope: .interface)
        case .toolCallsShowLookups: .init(category: .chats, section: "Tool rows", title: "Show tool lookups", scope: .interface)
        case .toolCallsStatusCurrentAction: .init(category: .chats, section: "Around the chat", title: "Current action in status", scope: .interface)
        case .toolCallsTurnSummary: .init(category: .chats, section: "Around the chat", title: "Turn summary", scope: .interface)
        case .toolCallsExplainApprovals: .init(category: .chats, section: "Around the chat", title: "Explain approvals in plain words", scope: .interface)
        case .chatScrollButtonSide: .init(category: .chats, section: "Conversation", title: "Scroll button side", scope: .synced)
        case .chatRightToLeftChatLayout: .init(category: .chats, section: "Conversation", title: "Right-to-left chat layout", scope: .synced)
        case .chatFilesButton: .init(category: .chats, section: "Conversation", title: "Files button", scope: .synced)
        case .chatOpensAgentFileAutomatically: .init(category: .chats, section: "Conversation", title: "Open the Agent's file automatically", scope: .synced)
        case .chatGitActions: .init(category: .chats, section: "Conversation", title: "Git actions", scope: .synced)
        case .navigationTasks: .init(category: .navigation, section: "Sidebar items", title: "Tasks", scope: .synced)
        case .navigationKanban: .init(category: .navigation, section: "Sidebar items", title: "Kanban", scope: .synced)
        case .navigationSkills: .init(category: .navigation, section: "Sidebar items", title: "Skills", scope: .synced)
        case .navigationMemory: .init(category: .navigation, section: "Sidebar items", title: "Memory", scope: .synced)
        case .navigationInsights: .init(category: .navigation, section: "Sidebar items", title: "Insights", scope: .synced)
        case .navigationFeedbackButton: .init(category: .navigation, section: "Sidebar items", title: "Feedback button", scope: .synced)
        case .navigationCronSessions: .init(category: .navigation, section: "Included chats", title: "Cron sessions", scope: .synced)
        case .navigationWebhookSessions: .init(category: .navigation, section: "Included chats", title: "Webhook sessions", scope: .synced)
        case .navigationCLISessions: .init(category: .navigation, section: "Included chats", title: "CLI sessions", scope: .device)
        case .navigationClaudeCodeSessions: .init(category: .navigation, section: "Included chats", title: "Claude Code sessions", scope: .device)
        case .navigationSubagentSessions: .init(category: .navigation, section: "Included chats", title: "Subagent sessions", scope: .synced)
        case .navigationSidebarQuotas: .init(category: .navigation, section: "Quotas", title: "Sidebar quotas", scope: .synced)
        case .navigationProviderIcons: .init(category: .navigation, section: "Quota display", title: "Provider icons", scope: .synced)
        case .navigationQuotaPercentage: .init(category: .navigation, section: "Quota display", title: "Quota percentage", scope: .synced)
        case .navigationQuotaRefresh: .init(category: .navigation, section: "Quota display", title: "Quota refresh", scope: .synced)
        case .notificationsPushNotifications: .init(category: .notificationsAndHaptics, section: "Push notifications", title: "Push notifications", scope: .device)
        case .notificationsTestNotification: .init(category: .notificationsAndHaptics, section: "Push notifications", title: "Test notification", scope: .device)
        case .notificationsResponseCompleteAlerts: .init(category: .notificationsAndHaptics, section: "Alert me when", title: "A reply finishes", scope: .device)
        case .notificationsApprovalAndQuestionAlerts: .init(category: .notificationsAndHaptics, section: "Alert me when", title: "Approval or question", scope: .device)
        case .notificationsBackgroundAlerts: .init(category: .notificationsAndHaptics, section: "Alert me when", title: "Sub-agent or background work", scope: .device)
        case .notificationsUpdateAvailable: .init(category: .notificationsAndHaptics, section: "Alert me when", title: "An update is available", scope: .device)
        case .notificationsHapticFeedback: .init(category: .notificationsAndHaptics, section: "Feel", title: "Haptics", scope: .synced)
        case .notificationsSessionAlertSounds: .init(category: .notificationsAndHaptics, section: "Feel", title: "Alert sounds", scope: .device)
        case .notificationsProviderQuotaAlerts: .init(category: .notificationsAndHaptics, section: "Provider quotas", title: "Provider quota alerts", scope: .synced)
        case .notificationsWarningAlerts: .init(category: .notificationsAndHaptics, section: "Provider quotas", title: "Warning alerts", scope: .synced)
        case .notificationsCriticalAlerts: .init(category: .notificationsAndHaptics, section: "Provider quotas", title: "Critical alerts", scope: .synced)
        case .notificationsTimeSensitive: .init(category: .notificationsAndHaptics, section: "Provider quotas", title: "Time Sensitive", scope: .synced)
        case .speechDictationProvider: .init(category: .speech, section: "Speech", title: "Dictation provider", scope: .synced)
        // TAL-2859: the profile's speaking voice, its Agent config and `.env`.
        case .speechAssistantEngine: .init(category: .speech, section: "Assistant voice", title: "Engine", scope: .profile)
        case .speechAssistantKey: .init(category: .speech, section: "Assistant voice", title: "API key", scope: .profile)
        case .speechAssistantVoice: .init(category: .speech, section: "Assistant voice", title: "Voice", scope: .profile)
        case .speechAssistantModel: .init(category: .speech, section: "Assistant voice", title: "Model", scope: .profile)
        // TAL-2915: Talaria's own switch in `settings.json`, never the Agent's `voice.thinking_sound`.
        case .speechTalkThinkingSound: .init(category: .speech, section: "Talk mode", title: "Thinking sound", scope: .interface)
        case .modelsDefaultModel: .init(category: .models, section: "Models", title: "Default model", scope: .profile)
        case .modelsDefaultReasoning: .init(category: .models, section: "Models", title: "Default reasoning", scope: .profile)
        case .modelsShowThinking: .init(category: .models, section: "Models", title: "Show thinking", scope: .profile)
        case .modelsAuxiliaryModels: .init(category: .models, section: "Models", title: "Auxiliary models", scope: .profile)
        case .modelsFallbackModels: .init(category: .models, section: "Fallback models", title: "Fallback models", scope: .profile)
        case .modelsMaxTokens: .init(category: .models, section: "Limits", title: "Max tokens", scope: .profile)
        case .modelsPrepareCompressionAhead: .init(category: .models, section: "Limits", title: "Prepare compression ahead", scope: .profile)
        case .systemNameNewChats: .init(category: .system, section: "Server behavior", title: "Name new chats", scope: .server)
        case .systemRefreshTitlesEvery: .init(category: .system, section: "Server behavior", title: "Refresh titles every", scope: .server)
        case .systemActivityCallDetails: .init(category: .system, section: "Server behavior", title: "Tool call details in Live Activities and alerts", scope: .server)
        case .systemScreen: .init(category: .system, section: "Server behavior", title: "Agent screen in chats", scope: .device)
        case .systemSendFeedback: .init(category: .system, section: "Feedback", title: "Send feedback", scope: .server)
        case .systemFeedbackOnScreenshot: .init(category: .system, section: "Feedback", title: "Feedback on screenshot", scope: .device)
        case .providersManageProviders: .init(category: .providers, section: "Providers", title: "Providers", scope: .profile)
        case .toolsXSearchProvider: .init(category: .tools, section: "X search", title: "Credential source", scope: .profile)
        case .toolsAgentApprovals: .init(category: .tools, section: "Approvals", title: "Agents can approve other chats' commands", scope: .profile)
        case .profilesList: .init(category: .profiles, section: "Profiles", title: "Profiles", scope: .server)
        case .profilesNewProfile: .init(category: .profiles, section: "Profiles", title: "New profile", scope: .server)
        case .workspacesAddWorkspace: .init(category: .workspaces, section: "Workspaces", title: "Add workspace", scope: .server)
        case .systemCheckForUpdates: .init(category: .system, section: "Updates", title: "Check automatically", scope: .server)
        case .systemApplyWebUpdatesAutomatically: .init(category: .system, section: "Updates", title: "Install Web updates automatically", scope: .server)
        case .systemContinueInterruptedChats: .init(category: .system, section: "Updates", title: "Continue interrupted chats", scope: .server)
        case .systemSummarizeUpdates: .init(category: .system, section: "Updates", title: "Summarize what changed", scope: .server)
        case .systemWebChannel: .init(category: .system, section: "Updates", title: "Web channel", scope: .server)
        case .systemAgentChannel: .init(category: .system, section: "Updates", title: "Agent channel", scope: .server)
        case .systemIgnoreAgentUpdates: .init(category: .system, section: "Updates", title: "Ignore Agent updates", scope: .server)
        case .systemCheckNow: .init(category: .system, section: "Versions", title: "Check for updates", scope: .server)
        case .systemTalariaWeb: .init(category: .system, section: "Versions", title: "Talaria Web", scope: .server)
        case .systemHermesAgent: .init(category: .system, section: "Versions", title: "Hermes Agent", scope: .server)
        case .systemAgentBackup: .init(category: .system, section: "Agent home", title: "Agent-home backup", scope: .server)
        case .systemAgentRestore: .init(category: .system, section: "Agent home", title: "Agent-home restore", scope: .server)
        case .logsFile: .init(category: .logs, section: "Logs", title: "File", scope: .server)
        case .logsLines: .init(category: .logs, section: "Logs", title: "Lines", scope: .server)
        case .logsLogText: .init(category: .logs, section: "Logs", title: "Log text", scope: .server)
        case .logsShare: .init(category: .logs, section: "Logs", title: "Share", scope: .server)
        case .serversList: .init(category: .servers, section: "Servers", title: "Servers", scope: .synced)
        case .serversAddServer: .init(category: .servers, section: "Servers", title: "Add server", scope: .synced)
        case .serversConnectionHeaders: .init(category: .servers, section: "Servers", title: "Connection headers", scope: .synced)
        case .serversSignOutOfThisServer: .init(category: .servers, section: "Server access", title: "Sign out of this server", scope: .device)
        case .liveActivitiesAndWidgetsDisplay: .init(category: .liveActivitiesAndWidgets, section: "Live Activities", title: "Display", scope: .synced)
        case .liveActivitiesAndWidgetsLiveActivityExcerpts: .init(category: .liveActivitiesAndWidgets, section: "Live Activities", title: "Live Activity excerpts", scope: .synced)
        case .liveActivitiesAndWidgetsCurrentCall: .init(category: .liveActivitiesAndWidgets, section: "Live Activities", title: "Current call", scope: .interface)
        case .liveActivitiesAndWidgetsProviderQuotas: .init(category: .liveActivitiesAndWidgets, section: "Widgets", title: "Provider quotas", scope: .device)
        case .siriAndShortcutsOpenTalariaSettings: .init(category: .siriAndShortcuts, section: "Siri & Shortcuts", title: "Open Talaria settings", scope: .device)
        case .dataAndStorageClearOfflineCache: .init(category: .dataAndStorage, section: "Offline data", title: "Clear offline cache", scope: .device)
        case .dataAndStorageAppLock: .init(category: .dataAndStorage, section: "App lock", title: "App lock", scope: .device)
        case .aboutVersion: .init(category: .about, section: "App", title: "Version", scope: .device)
        case .aboutBuild: .init(category: .about, section: "App", title: "Build", scope: .device)
        case .aboutWhatsNew: .init(category: .about, section: "App", title: "What's new", scope: .device)
        case .aboutSendFeedback: .init(category: .about, section: "App", title: "Send feedback", scope: .device)
        case .aboutPrivacyPolicy: .init(category: .about, section: "App", title: "Privacy policy", scope: .device)
        case .aboutSupport: .init(category: .about, section: "App", title: "Support", scope: .device)
        case .aboutAcknowledgements: .init(category: .about, section: "App", title: "Acknowledgements", scope: .device)
        case .developerStreamingLab: .init(category: .developer, section: "Developer", title: "Streaming lab", scope: .device)
        case .sidebarQuotasDetail: .init(category: .navigation, section: "Quotas group", title: "Detail", scope: .synced)
        case .sidebarQuotasProviderIcon: .init(category: .navigation, section: "Quotas group", title: "Provider icon", scope: .synced)
        case .sidebarQuotasQuotaRail: .init(category: .navigation, section: "Quotas group", title: "Quota rail", scope: .synced)
        case .sidebarQuotasPaceMarker: .init(category: .navigation, section: "Quotas group", title: "Pace marker", scope: .synced)
        case .sidebarQuotasColorByState: .init(category: .navigation, section: "Quotas group", title: "Color by state", scope: .synced)
        case .widgetColor: .init(category: .liveActivitiesAndWidgets, section: "Gauge", title: "Color", scope: .synced)
        case .widgetCustomColor: .init(category: .liveActivitiesAndWidgets, section: "Gauge", title: "Custom color", scope: .synced)
        case .widgetWeight: .init(category: .liveActivitiesAndWidgets, section: "Gauge", title: "Weight", scope: .synced)
        case .widgetAutomaticColor: .init(category: .liveActivitiesAndWidgets, section: "Gauge", title: "Automatic color", scope: .synced)
        case .widgetShowPaceMarker: .init(category: .liveActivitiesAndWidgets, section: "Gauge", title: "Show pace marker", scope: .synced)
        case .widgetProviderIcon: .init(category: .liveActivitiesAndWidgets, section: "Labels", title: "Provider icon", scope: .synced)
        case .widgetIconStyle: .init(category: .liveActivitiesAndWidgets, section: "Labels", title: "Icon style", scope: .synced)
        case .widgetStatus: .init(category: .liveActivitiesAndWidgets, section: "Labels", title: "Status", scope: .synced)
        case .widgetReset: .init(category: .liveActivitiesAndWidgets, section: "Labels", title: "Reset", scope: .synced)
        case .widgetLockScreenProviderIcon: .init(category: .liveActivitiesAndWidgets, section: "Lock Screen", title: "Provider icon", scope: .synced)
        case .widgetResetTime: .init(category: .liveActivitiesAndWidgets, section: "Lock Screen", title: "Reset time", scope: .synced)
        case .widgetQuotaWindow: .init(category: .liveActivitiesAndWidgets, section: "Lock Screen", title: "Quota window", scope: .synced)
        case .widgetPaceFooter: .init(category: .liveActivitiesAndWidgets, section: "Lock Screen", title: "Pace footer", scope: .synced)
        case .widgetTrackColor: .init(category: .liveActivitiesAndWidgets, section: "Surface", title: "Track color", scope: .synced)
        case .widgetCustomTrackColor: .init(category: .liveActivitiesAndWidgets, section: "Surface", title: "Custom track color", scope: .synced)
        case .widgetTrackOpacity: .init(category: .liveActivitiesAndWidgets, section: "Surface", title: "Track opacity", scope: .synced)
        case .widgetBackground: .init(category: .liveActivitiesAndWidgets, section: "Surface", title: "Background", scope: .synced)
        case .widgetCustomBackgroundColor: .init(category: .liveActivitiesAndWidgets, section: "Surface", title: "Custom background color", scope: .synced)
        case .widgetBackgroundOpacity: .init(category: .liveActivitiesAndWidgets, section: "Surface", title: "Background opacity", scope: .synced)
        case .widgetTap: .init(category: .liveActivitiesAndWidgets, section: "Behavior", title: "Tap", scope: .synced)
        case .widgetHealthy: .init(category: .liveActivitiesAndWidgets, section: "Automatic colors", title: "Healthy", scope: .synced)
        case .widgetWarning: .init(category: .liveActivitiesAndWidgets, section: "Automatic colors", title: "Warning", scope: .synced)
        case .widgetCritical: .init(category: .liveActivitiesAndWidgets, section: "Automatic colors", title: "Critical", scope: .synced)
        case .widgetStale: .init(category: .liveActivitiesAndWidgets, section: "Automatic colors", title: "Stale", scope: .synced)
        case .widgetUnavailable: .init(category: .liveActivitiesAndWidgets, section: "Automatic colors", title: "Unavailable", scope: .synced)
        case .providersOverPaceAt: .init(category: .providers, section: "Pace breakpoints", title: "Over pace at", scope: .profile)
        case .providersWarningBurnRate: .init(category: .providers, section: "Pace breakpoints", title: "Warning burn rate", scope: .profile)
        case .providersCriticalBurnRate: .init(category: .providers, section: "Pace breakpoints", title: "Critical burn rate", scope: .profile)
        case .providersProjectionAfter: .init(category: .providers, section: "Pace breakpoints", title: "Projection after", scope: .profile)
        case .providersWarningAt: .init(category: .providers, section: "Overall breakpoints", title: "Warning at", scope: .profile)
        case .providersCriticalAt: .init(category: .providers, section: "Overall breakpoints", title: "Critical at", scope: .profile)
        case .userProfileSessionsAvatar: .init(category: .appearance, section: "User profile", title: "Sessions avatar", scope: .synced)
        case .userProfileDisplayName: .init(category: .appearance, section: "User profile", title: "Display name", scope: .synced)
        case .userProfileInitials: .init(category: .appearance, section: "User profile", title: "Initials", scope: .synced)
        case .appleAccountContinueWithApple: .init(category: .servers, section: "Apple account", title: "Continue with Apple", scope: .device)
        case .appleAccountSyncServersSettings: .init(category: .servers, section: "iCloud sync", title: "Sync servers & settings", scope: .device)
        case .appleAccountICloudSync: .init(category: .servers, section: "iCloud sync", title: "iCloud sync", scope: .device)
        case .widgetCustomHealthyColor: .init(category: .liveActivitiesAndWidgets, section: "Automatic colors", title: "Custom healthy color", scope: .synced)
        case .widgetCustomWarningColor: .init(category: .liveActivitiesAndWidgets, section: "Automatic colors", title: "Custom warning color", scope: .synced)
        case .widgetCustomCriticalColor: .init(category: .liveActivitiesAndWidgets, section: "Automatic colors", title: "Custom critical color", scope: .synced)
        case .widgetCustomStaleColor: .init(category: .liveActivitiesAndWidgets, section: "Automatic colors", title: "Custom stale color", scope: .synced)
        case .widgetCustomUnavailableColor: .init(category: .liveActivitiesAndWidgets, section: "Automatic colors", title: "Custom unavailable color", scope: .synced)
        case .widgetProfiles: .init(category: .liveActivitiesAndWidgets, section: "Widgets", title: "Widget profiles", scope: .synced)
        case .widgetProfilesAppDefault: .init(category: .liveActivitiesAndWidgets, section: "Widget profiles", title: "App Default", scope: .synced)
        case .widgetProfilesSaved: .init(category: .liveActivitiesAndWidgets, section: "Widget profiles", title: "Widget profiles", scope: .synced)
        case .widgetProfilesSaveCurrent: .init(category: .liveActivitiesAndWidgets, section: "Widget profiles", title: "Save current settings", scope: .synced)
        case .appleAccountRelay: .init(category: .servers, section: "Talaria Relay", title: "Talaria Relay", scope: .device)
        case .appleAccountDisconnect: .init(category: .servers, section: "Manage", title: "Disconnect", scope: .device)
        case .appleAccountDeleteSyncedData: .init(category: .servers, section: "Manage", title: "Delete synced data…", scope: .synced)
        case .appleAccountSyncNow: .init(category: .servers, section: "iCloud sync", title: "Sync now", scope: .device)
        }
    }
}

extension ToolCallSetting {
    /// TAL-2341: its row on Settings › Chats › Tool Calls.
    public var index: SettingsIndex {
        switch self {
        case .formattedToolResults: .toolCallsFormattedResults
        case .inlineToolMedia: .toolCallsMedia
        case .toolRowOutcomes: .toolCallsOutcomes
        case .mergeRepeatedToolCalls: .toolCallsMergeRepeated
        case .liveToolProgress: .toolCallsLiveProgress
        case .showToolLookups: .toolCallsShowLookups
        case .statusChipCurrentAction: .toolCallsStatusCurrentAction
        case .turnSummary: .toolCallsTurnSummary
        case .explainApprovals: .toolCallsExplainApprovals
        }
    }
}
