import SwiftUI
import SwiftData
import UIKit
import PhotosUI
import UniformTypeIdentifiers
import TalariaKit

#if DEBUG
private struct ChatBodyEvaluationKey: EnvironmentKey {
    static let defaultValue: ChatBodyEvaluationRecorder? = nil
}

extension EnvironmentValues {
    var chatBodyEvaluation: ChatBodyEvaluationRecorder? {
        get { self[ChatBodyEvaluationKey.self] }
        set { self[ChatBodyEvaluationKey.self] = newValue }
    }
}
#endif

extension EnvironmentValues {
    /// Replaces the relay acknowledgement of the chat's viewed completions in hosted tests.
    @Entry var acknowledgeViewedCompletionsForTesting: ViewedCompletionAcknowledger.Acknowledge? = nil
    /// The window's pending session open, which this chat's first frames end (TAL-1412).
    @Entry var sessionOpenTrace: SessionOpenTrace? = nil
    /// How long a chat stays on screen in the foreground before it counts as viewed (TAL-1484); hosted tests shorten it.
    @Entry var chatViewedDwell: Duration = .seconds(2)
    /// The window's hinge from the session list's one hinge read (TAL-1460), nil without one.
    @Entry var windowHingeStatus: SessionRunMonitor.HingeStatus? = nil
    /// Talk mode's controller and capture in place of the App's, for hosted tests (TAL-1474).
    @Entry var talkModeController: TalkModeController? = nil
    @Entry var talkModeRecognizer: (any TalkRecognizing)? = nil
}

private enum GitChatAlert: Identifiable {
    case confirmRemote(GitRemoteAction)
    case dirtyCheckout(GitCheckoutTarget)
    case error(String)

    var id: String {
        switch self {
        case .confirmRemote(let action): "remote:\(action.rawValue)"
        case .dirtyCheckout(let target): "checkout:\(target.id)"
        case .error(let message): "error:\(message)"
        }
    }
}

private enum ActiveGitSheet: Identifiable {
    case changes
    case commit

    var id: Self { self }
}

/// What the per-turn diff sheet shows (issue #316): every changed file in the turn, or a
/// single file's diff (a recap-card row tap).
private enum TurnDiffPresentation: Identifiable {
    case turnFiles([GitFile])
    case file(GitFile)

    var id: String {
        switch self {
        case .turnFiles(let files): return "turn:" + files.map(\.id).joined(separator: "|")
        case .file(let file): return "file:" + file.id
        }
    }
}

/// The window owns the chat's explicit Files presentation and makes room for it (TAL-1453). Its chat reports the
/// current session and whether Files or a companion page needs that room (TAL-1458).
struct SplitFilesInspector {
    let isPresented: Binding<Bool>
    var widensChat: Bool
    let reportShown: (Bool) -> Void
    var reportSession: (SessionSummary, RetainedChat?) -> Void = { _, _ in }
    var offersCompanionPage = false
    var secondaryChat: AnyView?
    var onChatDrop: (([NSItemProvider]) -> Bool)?
    /// Whether a sidebar chat drag is over this chat; the window shows the dragged chat beside it meanwhile.
    var onChatDropHover: (Bool) -> Void = { _ in }
    var chatDropIsEnabled = false
    var chatSplitFraction: Binding<CGFloat> = .constant(0.5)
    var chatUsesFoldRegions = false
    /// Hiding the sidebar column would give a companion page room beside the chat (TAL-1539).
    var widensForCompanionPage = false
    /// The sidebar column took the companion page's room; hiding the column brings the page back (TAL-1540).
    var companionPageIsSuspended = false
    /// Whether the split shows its sidebar column. It changes in the column's own transaction, so the page slides with it.
    var sidebarColumnIsShown = false
    var reportCompanionPage: (Bool) -> Void = { _ in }
    /// The reader's Companion Page button brings a suspended page back, as it would a hidden one.
    var resumeCompanionPage: () -> Void = {}
    var reportEmptyTranscript: (Bool) -> Void = { _ in }
}

struct ChatView: View {
    @Environment(\.newChatDraftWindow) private var newChatDraftWindow
#if DEBUG
    @Environment(\.chatBodyEvaluation) private var recordBodyEvaluation
#endif
    @Environment(\.chatDivisionFramesForTesting) private var divisionFramesForTesting
    private var bottomAnchorID: String {
        latestTranscriptMessageID ?? ChatTranscriptView.emptyContainerID
    }
    private let transcriptMessageSpacing: CGFloat = 10
    private let transcriptBlockSpacing: CGFloat = 6
    private let composerAccessoryVerticalSpacing: CGFloat = 8

    @State private var modelSwitchAlert: ModelSwitchConfirmation?
    @State private var isModelPickerOnScreen = false
    /// TAL-1969: a vault prompt this viewer cannot answer and closed; the server's queue still holds it.
    @State private var closedVaultPromptID: String?
    @State private var completionAcknowledger = ViewedCompletionAcknowledger()
    @Environment(\.acknowledgeViewedCompletionsForTesting) private var acknowledgeViewedCompletionsForTesting
    @Environment(\.chatViewedDwell) private var viewedDwell
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.dismiss) private var dismiss
    @Environment(\.modelContext) private var modelContext
    @Environment(AuthManager.self) private var authManager: AuthManager?
    @Environment(\.sessionOpenTrace) private var sessionOpenTrace
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    /// The chat's frame, bars included: the size the companion page's split rule reads (TAL-1458).
    @State private var arrangementSize: CGSize = .zero
    /// TAL-1539: the companion page's opacity as it fades, and whether a hidden page stays until it has faded out.
    @State private var companionPageOpacity = 0.0
    @State private var companionPageFadesOut = false
    /// TAL-1540: the page that slides with the sidebar column, out past the trailing edge or back in beside the chat.
    @State private var slidingCompanionPage: SlidingCompanionPage?
    @State private var companionPagePreview = CompanionPagePreview()
    /// TAL-1541: the page's share of the arrangement, fully open and in book pose.
    @AppStorage(CompanionPageDivider.landscapeShareKey) private var companionPageLandscapeShare = CompanionPageDivider.defaultShare
    @AppStorage(CompanionPageDivider.bookPoseShareKey) private var companionPageBookPoseShare = CompanionPageDivider.defaultShare
    /// A drag of the page's divider in progress.
    @State private var companionPageDrag: CompanionPageDrag?
    @Environment(\.holdsForegroundLayout) private var holdsForegroundLayout
    @Environment(\.targetChatLayoutWidth) private var splitTargetChatLayoutWidth
    @State private var lastActiveLayoutSize: CGSize = .zero
    @AppStorage(AppHaptics.isEnabledKey) private var isHapticsEnabled = true
    @AppStorage(StreamingSendBehavior.storageKey) private var streamingSendBehaviorRawValue = StreamingSendBehavior.steer.rawValue
    @AppStorage(ResponseCompletionNotifications.isEnabledKey) private var isResponseCompletionNotificationsEnabled = false
    @AppStorage(AgentRunLiveActivityPrivacy.showsResponseExcerptsKey) private var showsLiveActivityResponseExcerpts = false
    @AppStorage(ChatTranscriptDisplaySettings.showsThinkingAndToolCardsKey) private var showsThinkingAndToolCards = true
    @AppStorage(ChatTranscriptDisplaySettings.rtlChatLayoutEnabledKey) private var rtlChatLayoutEnabled = ChatTranscriptDisplaySettings.rtlChatLayoutDefaultEnabled
    @AppStorage(ChatScrollToBottomButtonSide.storageKey) private var scrollToBottomButtonSideRawValue = ChatScrollToBottomButtonSide.right.rawValue
    @AppStorage(SectionVisibilitySettings.chatFilesKey) private var showsFilesButton = true
    @AppStorage(SectionVisibilitySettings.chatGitKey) private var showsGitControls = true
    @AppStorage(SectionVisibilitySettings.chatScreenKey) private var isScreenEnabled = true

    /// The chat's session. A new chat starts with a provisional one, without an ID, and takes on
    /// the session the server creates in place (TAL-636).
    @State private var session: SessionSummary
    /// Creates a new chat's session; nil for a chat that already has one.
    let startSession: (() async -> ChatSessionStartResult)?
    private let newChatModeOwner: SessionListViewModel?
    let server: URL
    let onAPIError: (Error) -> Void
    let loadsInitialMessages: Bool
    /// Dictation in the composer ("New Chat with Voice", #338) or Talk mode ("Talk to Talaria", TAL-1474) starts once
    /// the chat appears; nil for normal opens.
    let voiceStart: NewChatVoiceStart?
    let isExplicitNewChat: Bool
    let draftStore: ChatDraftStore
    /// Store holding the durable app-owned copies of staged attachments.
    let draftAttachmentStore: any ChatDraftAttachmentStoring
    /// True only for the pending-new-chat flow: after the composer configuration
    /// loads, the restored draft's settings snapshot is applied (each value
    /// revalidated against the live server configuration). Existing sessions
    /// load their configuration from the server and never re-apply a snapshot.
    let restoresDraftSettings: Bool
    let onConversationStarted: () -> Void
    let splitFilesInspector: SplitFilesInspector?
    let makePrimary: (() -> Void)?
    let closeSecondary: (() -> Void)?
    let paneUsesFoldRegions: Bool
    /// This chat's owner, shared with the session list when navigation moves it between layouts or panes (TAL-1477).
    @State private var retained: RetainedChat?
    /// The retained chat's editor handle, shared by every composer this chat mounts.
    @State private var composerCaret: ComposerCaret
    /// True while this view carries on a chat a replaced view was showing, which is still loaded and running.
    @State private var takesOverLiveChat: Bool
    /// The row a taken-over transcript reopens at, when its reader had scrolled away from the latest message.
    @State private var restoredReadingRowID: String?
    @State private var isResolvingSearchLanding: Bool
    @State private var searchLandingRowID: String?
    @State private var find: ChatFindPresentation?
    @State private var serverSupportsFind = false
    @State private var findBarHeight: CGFloat = 0

    private let hasInitialDraft: Bool
    @State private var draftMessageStorage = ""
    @State private var draftWriteRevision = 0
    @State private var draftRevision = 0
    @State private var draftTextWriteID: UUID?

    /// Every write bumps `draftWriteRevision`, so the composer can order the updates
    /// it receives and ignore one a newer write has already superseded. Without that
    /// order it cannot tell a deliberate replacement from a superseded snapshot, and
    /// applying the wrong one destroys in-progress IME composition (TAL-159).
    private var draftMessage: String {
        get { draftMessageStorage }
        nonmutating set {
            draftMessageStorage = newValue
            draftWriteRevision &+= 1
        }
    }
    @State private var isScrolledNearBottom = true
    /// Debounced "Syncing messages" pill (TAL-436); each chat's view starts it hidden.
    @State private var showsSyncingPill = false
    @State private var isReadingOlderTranscript = false
    @State private var followLatch = ChatScrollPolicy.FollowLatch()
    @State private var followScrollGeneration = 0
    /// While settling, the transcript's bottom size-change anchor and follow-driven
    /// scrolls are suspended so a disclosure toggle grows or shrinks in place.
    @State private var disclosureSettle = ChatScrollPolicy.DisclosureSettle()
    /// Bumped when a follow the settling suspension blocked is due (TAL-151).
    @State private var followReplayRequest = 0
    /// While set and in the future, auto-follow scrolls snap instead of animating, so
    /// the cache-first → network reconcile re-pins to the bottom without a jump (#289).
    @State private var cacheFirstSnapUntil: Date?
    @State private var forkedSession: SessionSummary?
    /// TAL-1965: the decision review pushed over the chat; nil while none is open.
    @State private var openedDecisionReviewID: String?
    /// TAL-1997: the terminal a `terminal_open` card pushed over the chat; nil while none is open.
    @State private var openedTerminal: TerminalFollowModel?
    @State private var showsAgentScreen = false
    @State private var removedForkedSession: SessionSummary?
    @State private var editContext: MessageActionContext?
    @State private var editDraft = ""
    @State private var showEditSheet = false
    /// True until the edit sheet's dismissal finishes, so a confirmation the send brings back presents after it (TAL-929).
    @State private var isEditSheetOnScreen = false
    @State private var showApprovalBypassOffConfirmation = false
    /// The Agent's notices dismissed on this device (TAL-831); a notice whose text changes shows again.
    @State private var dismissedSessionNotices: Set<SessionNotice> = []
    /// The measured height of compact entries that reserve transcript space.
    @State private var compactStatusHeight: CGFloat = 0
    @State private var noticeChipHeight: CGFloat = 0
    @State private var showsQueuedMessagesSheet = false
    /// TAL-2021: the approval folded into its chip; a new approval arrives expanded.
    @State private var collapsedApprovalID: String?
    @State private var showsBackgroundWorkSheet = false
    /// TAL-2333: the unit a delegation row's subagent opened in the Background tasks sheet.
    @State private var focusedBackgroundTaskID: String?
    @State private var selectableResponseText: SelectableTextPresentation?
    @State private var attachmentPreviewItem: ChatAttachmentPreviewItem?
    @State private var transcriptMediaPreviewItem: TranscriptMediaPreviewItem?
    @State private var openedCodeBlockPreview: TranscriptDiagramPreview?
    @State private var pendingReportLink: URL?
    /// A workspace file a chat link named; shown in the source viewer at its line.
    @State private var openedFileLink: WorkspaceFileLink?
    @State private var openedWebPage: InAppSafariPage?
    @State private var webLinkOpenTask: Task<Void, Never>?
    @State private var pendingProfileSelection: ProfileSummary?
    @State private var showProfileNewSessionConfirmation = false
    @State private var goalDraft = ""
    @State private var showsGoalSheet = false
    @State private var activeGitSheet: ActiveGitSheet?
    @State private var turnDiffPresentation: TurnDiffPresentation?
    @State private var viewModel: ChatViewModel
    @State private var gitAvailabilityViewModel: GitWorkspaceAvailabilityViewModel
    @State private var gitToastState = GitActionToastState()
    @State private var gitAlert: GitChatAlert?
    @State private var composerHeight: CGFloat = 52
    @State private var hasMeasuredComposer = false
    /// Bumped by the scroll-to-latest chip; the transcript scrolls on each change.
    @State private var scrollToBottomRequest = 0
    @State private var clarificationPanelHeight: CGFloat = 320
    @State private var composerAvailableHeight: CGFloat = 0
    @State private var tabletopIsActive = false
    /// Nil until the accessories above the composer first report; tabletop sizes the composer from them.
    @State private var composerAccessoriesHeight: CGFloat?
    @State private var keyboardIsVisible = false
    @Environment(\.divisionRegionGeometry) private var divisionGeometry
    @State private var composerIsFocused = false
    @State private var composerRequiresExpandedPresentation = false
    @State private var stagingAttachmentBatches = 0
    @State private var didHydrateDraft = false
    /// True from the moment hydration finds persisted attachment records until
    /// their restore pass finishes. It gates `syncDraftAttachments` across the
    /// whole window, so the not-yet-rebuilt composer strip can never overwrite
    /// the persisted set.
    @State private var isRestoringDraftAttachments = false
    /// Records hydration found, handed to the restore pass that runs alongside
    /// the transcript load rather than in front of it.
    @State private var draftAttachmentsAwaitingRestore: [ChatDraftAttachment] = []
    /// Saved records without a visible pending owner stay here for a later restore.
    /// Visible failed uploads own their retry and durable copy in the coordinator.
    @State private var draftAttachmentsPendingRetry: [ChatDraftAttachment] = []
    @State private var lastSyncedDraftAttachments: [ChatDraftAttachment] = []
    @State private var restoredDraftSettings: ChatDraftSettings?
    @State private var didApplyRestoredDraftSettings = false
    @Environment(\.sessionActions) private var sessionActions
    @Environment(\.navigationHasVerticalToolbar) private var navigationHasVerticalToolbar
    /// The side of the Duo's vertical bar this chat's items sit on; Talk mode's full screen puts its items there too.
    @State private var observedVerticalToolbarEdge: HorizontalEdge?
    private var observedVerticalToolbar: Bool { observedVerticalToolbarEdge != nil }
    @Environment(\.windowHingeStatus) private var windowHingeStatus
    @Environment(\.talkModeController) private var injectedTalk
    @Environment(\.talkModeRecognizer) private var injectedTalkRecognizer
    @AppStorage(HeaderLogoColor.storageKey) private var talkAccentHex = HeaderLogoColor.defaultHex
    @AppStorage(ComposerSTTProviderPreference.storageKey) private var talkSTTPreferenceRawValue = ComposerSTTProviderPreference.defaultValue.rawValue
    /// Talk mode's full screen is presented, and separately shown, so it can fade out before it goes (TAL-1474).
    @State private var talkFullPresented = false
    @State private var talkFullShown = false
    /// The vertical bar's side as the full screen opened, which it keeps until it closes (TAL-2917).
    @State private var talkBarEdge: HorizontalEdge?
    @State private var didAutoStartTalk = false
    private var hasVerticalToolbar: Bool { navigationHasVerticalToolbar == true || observedVerticalToolbar }
    /// The Duo's vertical bar inset, which the leading pane's copy of the bar mirrors.
    @State private var verticalBarWidth: CGFloat = 0
    @State private var sidebarChatDrop = SidebarChatDropDelegate()

    @Environment(\.appearedNavigationRoot) private var appearedNavigationRoot
    @State private var observedInitialAppearance = false
    private var didCompleteInitialAppearance: Bool {
        observedInitialAppearance || (retained != nil && appearedNavigationRoot === retained)
    }
    @State private var isInitialComposerFocusContentReady = false
    @State private var didApplyInitialComposerFocusPolicy = false
    @State private var shouldRestoreComposerFocusAfterPreview = false
    @State private var notificationOffer: NotificationOffer?
    @State private var isNotificationOfferSceneActive = false
    @State private var responseCompletionNotificationTracker = ResponseCompletionNotificationTracker()
    @State private var responseCompletionBackgroundTask: UIBackgroundTaskIdentifier = .invalid
    @State private var activeStreamStatusRefreshTask: Task<Void, Never>?
    @State private var initialAttachments: [SharedAttachmentImport]
    @State private var didUploadInitialAttachments = false
    @State private var initialImportedAttachmentIDs = Set<UUID>()
    /// While a new chat's session is being created, or after creating it failed (TAL-636).
    @State private var sessionStart: ComposerSessionStart?
    @State private var sessionStartTask: Task<Bool, Never>?
    @State private var pendingCreationSettings: ChatDraftSettings?
    @State private var pendingCreationInteractionGeneration: Int?
    @State private var isOpeningFiles = false
    @State private var showsFilesBrowser = false
    @State private var sessionStartGeneration = 0
    @State private var pendingFirstDraft: String?
    @State private var pendingSubmissionAttachmentIDs = Set<UUID>()

    init(
        session: SessionSummary,
        server: URL,
        onAPIError: @escaping (Error) -> Void,
        initialDraft: String? = nil,
        initialAttachments: [SharedAttachmentImport] = [],
        loadsInitialMessages: Bool = true,
        voiceStart: NewChatVoiceStart? = nil,
        isExplicitNewChat: Bool = false,
        draftStore: ChatDraftStore? = nil,
        draftAttachmentStore: (any ChatDraftAttachmentStoring)? = nil,
        restoresDraftSettings: Bool = false,
        startSession: (() async -> ChatSessionStartResult)? = nil,
        viewModel: ChatViewModel? = nil,
        onConversationStarted: @escaping () -> Void = {},
        sessionListOwner: SessionListViewModel? = nil,
        splitFilesInspector: SplitFilesInspector? = nil,
        retained: RetainedChat? = nil,
        makePrimary: (() -> Void)? = nil,
        closeSecondary: (() -> Void)? = nil,
        paneUsesFoldRegions: Bool = false,
        newChatModeOwner: SessionListViewModel? = nil
    ) {
        _session = State(initialValue: session)
        self.newChatModeOwner = newChatModeOwner
        self.startSession = startSession
        self.server = server
        self.onAPIError = onAPIError
        self.loadsInitialMessages = loadsInitialMessages
        self.voiceStart = voiceStart
        self.isExplicitNewChat = isExplicitNewChat
        self.draftStore = draftStore ?? .shared
        let resolvedDraftAttachmentStore = draftAttachmentStore ?? ChatDraftAttachmentStore.shared
        self.draftAttachmentStore = resolvedDraftAttachmentStore
        self.restoresDraftSettings = restoresDraftSettings
        self.onConversationStarted = onConversationStarted
        self.splitFilesInspector = splitFilesInspector
        self.makePrimary = makePrimary
        self.closeSecondary = closeSecondary
        self.paneUsesFoldRegions = paneUsesFoldRegions
        let unappliedDraft = retained?.hasAppliedInitialDraft == true ? nil : initialDraft
        hasInitialDraft = unappliedDraft != nil
        _draftMessageStorage = State(initialValue: unappliedDraft ?? "")
        _initialAttachments = State(initialValue: initialAttachments)
        let retained = retained ?? RetainedChat(viewModel: viewModel ?? Self.makeViewModel(
            session: session,
            server: server,
            draftAttachmentStore: resolvedDraftAttachmentStore,
            sessionListOwner: sessionListOwner
        ), session: session)
        _viewModel = State(initialValue: retained.viewModel)
        _gitAvailabilityViewModel = State(initialValue: retained.gitAvailability ?? GitWorkspaceAvailabilityViewModel(
            session: session,
            server: server
        ))
        _retained = State(initialValue: retained)
        _composerCaret = State(initialValue: retained.composerCaret)
        _takesOverLiveChat = State(initialValue: retained.isLive)
        let readerRowID = retained.searchLandingRowID ?? retained.readingRowID
        _restoredReadingRowID = State(initialValue: readerRowID)
        _followLatch = State(initialValue: ChatScrollPolicy.FollowLatch(isFollowing: readerRowID == nil))
        _isResolvingSearchLanding = State(initialValue: retained.searchLandingTarget != nil)
    }

    static func makeViewModel(
        session: SessionSummary,
        server: URL,
        draftAttachmentStore: any ChatDraftAttachmentStoring = ChatDraftAttachmentStore.shared,
        sessionListOwner: SessionListViewModel? = nil
    ) -> ChatViewModel {
        ChatViewModel(
            session: session,
            server: server,
            showsLiveActivityResponseExcerpts: UserDefaults.standard.bool(
                forKey: AgentRunLiveActivityPrivacy.showsResponseExcerptsKey
            ),
            draftAttachmentStore: draftAttachmentStore,
            responseCache: .app(server: server),
            networkPath: NetworkPathObserver.shared,
            sessionListOwner: sessionListOwner
        )
    }

    // Extracted from `body` so the type-checker doesn't have to solve the whole composer
    // call alongside the rest of the screen in one expression (#316 pushed it over the
    // "unable to type-check in reasonable time" limit).
    private func messageComposer(availableHeight: CGFloat) -> some View {
        let prompt = viewModel.pendingActionCoordinator.clarificationPrompt
        return messageComposerInput(prompt: prompt, availableHeight: availableHeight)
            // Replacing the input also cancels picker presentation; dictation, which the chat owns, stops with it.
            .id(prompt?.id ?? "message")
            .onChange(of: prompt?.id) { viewModel.voiceInput.stopBeforeSubmittingDraft() }
            .adaptiveReadableContent(maxWidth: AdaptiveReadableContentWidth.chat)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: {
            composerHeight = $0
            if $0 > 0 { hasMeasuredComposer = true }
        }
        .environment(\.layoutDirection, chatLayoutDirection)
        .background(
            NavigationAppearanceCompletionObserver(action: handleInitialAppearanceCompletion)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        )
    }

    private func messageComposerInput(prompt: ClarificationPromptState?, availableHeight: CGFloat) -> some View {
        MessageComposerView(
            draft: prompt == nil ? $draftMessageStorage : clarificationDraftBinding,
            draftWriteRevision: $draftWriteRevision,
            onDraftEdit: { editComposerDraft($0, promptID: prompt?.id, modelPreferences: $1) },
            clarificationPanelHeight: $clarificationPanelHeight,
            availableHeight: availableHeight,
            heightAboveComposer: composerAccessoryVisibleItemCount > 0 ? (composerAccessoriesHeight ?? 0) + 8 : 0,
            isFocused: $composerIsFocused,
            isSending: prompt != nil ? viewModel.pendingActionCoordinator.isRespondingToClarification : viewModel.isSubmittingMessage,
            isCompressingSession: prompt == nil && viewModel.isCompressingSession,
            isWaitingForStream: prompt == nil && viewModel.activeStreamID != nil,
            isCancellingStream: prompt == nil && viewModel.isCancellingStream,
            isOfflineReadOnly: viewModel.isViewingCachedData,
            isSessionReadOnly: viewModel.isComposerReadOnly,
            isVerifyingSessionAccess: viewModel.isVerifyingSessionAccess,
            ownerAttachment: viewModel.ownerAttachment,
            isChromeCompactWithoutDraft: isComposerChromeCompactWithoutDraft,
            errorMessage: prompt == nil ? viewModel.sendErrorMessage : nil,
            warningMessage: prompt == nil ? viewModel.streamWarningMessage : nil,
            configurationErrorMessage: prompt == nil ? viewModel.composerConfigurationErrorMessage : nil,
            ownerModelChangeMessage: prompt == nil ? viewModel.ownerModelChangeMessage : nil,
            contextWindowSnapshot: viewModel.contextWindowSnapshot,
            gitViewModel: gitAvailabilityViewModel,
            modelGroups: viewModel.modelCatalogGroups,
            selectedModelID: viewModel.selectedModelID,
            selectedModelProviderID: viewModel.selectedModelProviderID,
            selectedModelOptionID: viewModel.selectedModelOptionID,
            selectedModelTitle: viewModel.selectedModelTitle,
            workspaceRoots: viewModel.workspaceRoots,
            selectedWorkspacePath: viewModel.selectedWorkspacePath,
            selectedWorkspaceName: viewModel.selectedWorkspaceName,
            workspaceSuggestions: viewModel.workspaceSuggestions,
            workspaceManagementServer: server,
            personalitySuggestions: viewModel.personalitySuggestions,
            skillSuggestions: viewModel.skillSlashSuggestions,
            agentCommands: viewModel.agentCommands,
            profileOptions: viewModel.profileOptions,
            isSingleProfileMode: viewModel.isSingleProfileMode,
            selectedProfileName: viewModel.selectedProfileName,
            selectedProfileTitle: viewModel.selectedProfileTitle,
            selectedReasoningEffort: viewModel.selectedReasoningEffort,
            supportedReasoningEfforts: viewModel.supportedReasoningEfforts,
            showsReasoningControl: viewModel.showsReasoningEffortControl,
            isResettingReasoning: viewModel.isResettingOwnerReasoning,
            isUpdatingConfiguration: viewModel.isUpdatingComposerConfiguration,
            pendingAttachments: viewModel.attachmentCoordinator.composerAttachments,
            // An in-flight draft restore counts as an upload in progress: until
            // it finishes, the composer does not yet hold the attachments the
            // user expects this message to carry.
            isUploadingAttachment: prompt == nil && (viewModel.attachmentCoordinator.isUploadingAttachment || isRestoringDraftAttachments || stagingAttachmentBatches > 0),
            attachmentUploadCount: viewModel.attachmentCoordinator.uploadInFlightCount,
            attachmentUploadGeneration: viewModel.attachmentCoordinator.uploadStartGeneration,
            isSendingVoiceNote: viewModel.isSendingVoiceNote,
            hasUnsentVoiceNote: viewModel.pendingVoiceDraft != nil,
            autoStartsVoiceInput: prompt == nil && voiceStart == .dictation,
            voiceInputRequestID: 0,
            voiceInput: viewModel.voiceInput,
            apiClient: viewModel.client,
            uploadAttachmentErrorMessage: prompt == nil ? viewModel.attachmentCoordinator.uploadAttachmentErrorMessage : nil,
            onSend: { behavior in
                Task {
                    guard prompt?.id == viewModel.pendingActionCoordinator.clarificationPrompt?.id else { return }
                    if let prompt {
                        await submitClarification(promptID: prompt.id)
                    } else {
                        await sendDraftMessage(behavior: behavior)
                    }
                }
            },
            onSendAs: { command in
                Task { await sendDraftMessage(as: command) }
            },
            onSendVoiceNote: { data, filename in
                Task { await sendVoiceNote(audioData: data, filename: filename) }
            },
            onCancel: {
                Task { await cancelStream() }
            },
            onSelectModel: { option, effort in
                Task {
                    guard viewModel.pendingActionCoordinator.clarificationPrompt == nil else { return }
                    let didSelect = await viewModel.selectComposerModel(option, reasoningEffort: effort)
                    if didSelect {
                        ChatHaptics.configurationSelected(isEnabled: isHapticsEnabled)
                    }
                }
            },
            onModelPickerOpen: {
                await viewModel.refreshModelCatalogForPickerOpen()
            },
            requiresModelSwitchConfirmation: viewModel.modelSwitchConfirmation != nil,
            onModelPickerPresentationChange: { isOnScreen in
                isModelPickerOnScreen = isOnScreen
                modelSwitchAlert = isOnScreen ? nil : viewModel.modelSwitchConfirmation
            },
            onLoadWorkspaceSuggestions: { prefix in
                await viewModel.loadWorkspaceSuggestions(prefix: prefix)
            },
            onWorkspaceRegistryChanged: {
                await viewModel.refreshWorkspaceRoots()
            },
            onLoadPersonalitySuggestions: {
                await viewModel.loadPersonalitySuggestions()
            },
            onLoadSkillSuggestions: {
                await viewModel.loadSkillSlashSuggestions()
            },
            onSelectWorkspace: { path in
                guard viewModel.pendingActionCoordinator.clarificationPrompt == nil else { return }
                let didSelect = await viewModel.selectWorkspacePath(path)
                if didSelect {
                    ChatHaptics.configurationSelected(isEnabled: isHapticsEnabled)
                }
            },
            onSelectProfile: { profile in
                handleProfileSelection(profile)
            },
            onSelectReasoningEffort: { effort in
                Task {
                    guard viewModel.pendingActionCoordinator.clarificationPrompt == nil else { return }
                    let didSelect = await viewModel.selectReasoningEffort(effort)
                    if didSelect {
                        ChatHaptics.configurationSelected(isEnabled: isHapticsEnabled)
                    }
                }
            },
            onHeightChange: { _ in },
            onPhotoItemSelected: { item in
                Task { await handlePhotoSelection(item) }
            },
            onFileURLsSelected: { urls in
                Task { await handleSelectedFileURLs(urls) }
            },
            onPasteFileProviders: { providers in
                Task { await handlePastedFileProviders(providers) }
            },
            onPasteFileURLs: { urls in
                Task { await handlePastedFileURLs(urls) }
            },
            onPasteImageProviders: { providers in
                Task { await handlePastedImageProviders(providers) }
            },
            onPasteImages: { images in
                Task { await handlePastedImages(images) }
            },
            onDropAttachmentProviders: { providers in
                Task { await handleDroppedAttachmentProviders(providers) }
            },
            onRemoveAttachment: { id in
                // The receipt also fences a restore response that is still in flight.
                lastSyncedDraftAttachments.removeAll { $0.id == id }
                draftAttachmentsPendingRetry.removeAll { $0.id == id }
                viewModel.attachmentCoordinator.removePendingAttachment(id: id)
                if lastSyncedDraftAttachments.isEmpty { isRestoringDraftAttachments = false }
                syncDraftAttachments()
            },
            onPreviewAttachment: { attachment in
                presentPreviewRestoringComposerFocusIfNeeded {
                    attachmentPreviewItem = ChatAttachmentPreviewItem(pending: attachment)
                }
            },
            onDismissUploadAttachmentError: {
                viewModel.attachmentCoordinator.setUploadAttachmentError(nil)
            },
            onDismissComposerError: { viewModel.clearComposerErrors(modelPreferences: $0) },
            onSelectGitBranch: { target in
                Task { await performGitCheckout(target) }
            },
            onCreateGitBranch: { target in
                Task { await performGitCheckout(target) }
            },
            onRefreshGitBranches: {
                Task { await gitAvailabilityViewModel.loadBranches() }
            },
            onVoiceInputRequestHandled: {},
            onExpandedPresentationRequirementChange: { isRequired in
                composerRequiresExpandedPresentation = isRequired
            },
            caret: composerCaret,
            talkStrip: talkShowsStrip ? talk : nil,
            onStartTalk: talkEntry,
            clarificationPrompt: prompt,
            clarificationErrorMessage: viewModel.pendingActionCoordinator.clarificationErrorMessage,
            clarificationSelectedChoices: viewModel.pendingActionCoordinator.clarificationSelectedChoices,
            onToggleClarificationChoice: { choice in
                guard let prompt else { return }
                viewModel.pendingActionCoordinator.toggleClarificationChoice(choice, promptID: prompt.id)
            },
            onSelectClarificationQuestion: { index in
                guard let prompt else { return }
                viewModel.pendingActionCoordinator.selectClarificationStep(index, promptID: prompt.id)
            },
            onSubmitClarification: { response in
                guard let prompt else { return }
                Task { await submitClarification(response, promptID: prompt.id) }
            },
            approval: prompt == nil ? approvalContent : nil,
            connectionOperation: viewModel.pendingActionCoordinator.connectionOperation,
            connectionRunningTargets: viewModel.pendingActionCoordinator.connectionRunningTargets,
            connectionErrorMessage: viewModel.pendingActionCoordinator.connectionErrorMessage,
            onConnectionMove: { move, env in
                guard let opID = viewModel.pendingActionCoordinator.connectionOperation?.opId else { return }
                Task { await viewModel.pendingActionCoordinator.respondToConnectionOperation(move, env: env, opID: opID) }
            },
            onDismissConnection: {
                guard let opID = viewModel.pendingActionCoordinator.connectionOperation?.opId else { return }
                viewModel.pendingActionCoordinator.dismissConnectionOperation(opID: opID)
            },
            executionModes: viewModel.hasSession || sessionStart == .starting || viewModel.selectedProfileName != newChatModeOwner?.activeProfileName ? [] : (newChatModeOwner?.newChatComposerExecutionModes ?? []),
            selectedExecutionMode: retained?.creationExecutionMode ?? newChatModeOwner?.selectedNewChatExecutionMode ?? .normal,
            onSelectExecutionMode: { newChatModeOwner?.selectNewChatExecutionMode($0) },
            sessionStart: isOpeningFiles && !viewModel.isSubmittingMessage ? nil : sessionStart,
            hasSession: viewModel.hasSession,
            sessionToolsets: viewModel.sessionToolsets,
            onLoadToolsets: { try await viewModel.loadToolsetsCatalog(query: $0) },
            onSaveToolsets: { names in
                await viewModel.saveSessionToolsets(names)
                return viewModel.sessionToolsets ?? SessionToolsets(names: nil)
            }
        )
    }

    private func transcriptMediaPreviewView(for item: TranscriptMediaPreviewItem) -> some View {
        TranscriptMediaPreviewView(
            server: server,
            item: item,
            reportURL: viewModel.client.transcriptHTMLPreviewURL(for: item.reference),
            onReportLink: { url in
                pendingReportLink = url
                transcriptMediaPreviewItem = nil
            },
            onAPIError: onAPIError
        )
    }

    private var transcriptMediaSessionID: String? {
        guard let sessionID = session.sessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !sessionID.isEmpty
        else {
            return nil
        }
        return sessionID
    }

    private var transcriptMediaCacheNamespace: String {
        "\(server.absoluteString)|\(transcriptMediaSessionID ?? "local:\(session.id)")"
    }

    private var chatLayout: some View {
        GeometryReader { geometry in
            let layoutSize = layoutInputs.size(in: geometry, width: targetChatLayoutWidth)
            let viewportSize = layoutInputs.size(in: geometry)
            let blockSize = hasVerticalDivision && targetChatLayoutWidth == nil ? viewportSize : layoutSize
            let frames = layoutInputs.frames(in: geometry, width: targetChatLayoutWidth)
            // Both transcript and composer take their destination width before the column moves.
            let composerFrame = frames.composer
            // The composer slides in with the chat once measured; the push need not finish first (TAL-1679).
            let showsComposer = hasMeasuredComposer && (!frames.isTabletop || composerAccessoriesHeight != nil)
                && composerFrame.width > 0 && composerFrame.height > 0
            ZStack(alignment: .bottom) {
                VStack(spacing: 0) {
                    if viewModel.isViewingCachedData {
                        ChatOfflineCacheBanner()
                    }

                    listenPlaybackBar

                    ChatMessageListView(chat: self, viewModel: viewModel, companionPageIsBeside: companionPageIsBeside)
                        // Scope RTL to the chat transcript only (#259): the offline
                        // banner above stays in the app's default direction.
                        .environment(\.layoutDirection, chatLayoutDirection)
                }
                .frame(width: hasVerticalDivision ? frames.transcript.width : nil,
                       height: hasVerticalDivision || frames.isTabletop ? frames.transcript.height : nil, alignment: .top)
#if DEBUG
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { recordBodyEvaluation?.recordTranscriptFrame($0) }
#endif
                .frame(maxHeight: .infinity, alignment: .top)
                .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: viewModel.showsListenPlaybackBar)
                .frame(width: layoutSize.width, height: layoutSize.height)
                // Its leading edge rides the moving pane edge, so the column never covers it or leaves a gap.
                .padding(.leading, frames.transcript.minX)
                .frame(width: blockSize.width, height: blockSize.height, alignment: .leading)

                ZStack(alignment: .bottom) {
                    BottomComposerMaterialFade(composerHeight: visibleComposerHeight)
                    composerAccessoryStack
                    messageComposer(availableHeight: composerFrame.height)
                        .opacity(hidesComposerWhileFinding ? 0 : 1)
                        .allowsHitTesting(!hidesComposerWhileFinding)
                        .accessibilityHidden(hidesComposerWhileFinding)
                }
                // An empty accessory stack never reports; its height is then known to be zero.
                .onChange(of: composerAccessoryVisibleItemCount, initial: true) { _, count in
                    if count == 0, composerAccessoriesHeight == nil { composerAccessoriesHeight = 0 }
                }
                .environment(\.tabletopComposerHeight, frames.isTabletop ? max(0, composerFrame.height - (composerAccessoriesHeight ?? 0) - 8) : nil)
                .frame(width: composerFrame.width, height: frames.isTabletop ? composerFrame.height : nil, alignment: .bottom)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
                // Measure the live pane and composer before its first visible layout; never fade in a provisional size.
                .opacity(showsComposer ? 1 : 0)
                .animation(nil, value: showsComposer)
                // A new chat loads nothing: the composer's first visible frame is its root (TAL-1412).
                .onChange(of: showsComposer, initial: true) { _, shows in
                    if shows, !viewModel.hasSession { traceTranscriptReady(.composer) }
                }

            }
            // A fixed destination layout anchored to the pane's trailing edge, which is the screen edge and never
            // moves: the chat snaps to its final wrap and place once, and the column slides over or into the
            // space it leaves, as the ChatGPT app does. Animating this inner width would re-wrap text every frame.
            .frame(width: blockSize.width, height: blockSize.height)
            .transaction(value: blockSize.width) {
                $0.animation = nil
                $0.disablesAnimations = true
            }
            .transaction { transaction in
                if transaction.animation == SessionListMotion.foldAnimation(reduceMotion: false) {
                    transaction.animation = nil
                    transaction.disablesAnimations = true
                }
            }
            // A page returning beside the chat keeps its room at the trailing edge (TAL-1540).
            .padding(.trailing, returningCompanionPageWidth)
            .frame(width: viewportSize.width, height: viewportSize.height, alignment: chatFollowsLeadingEdge ? .leading : .trailing)
            .clipShape(PaneEdgeClip())
        }
        .onGeometryChange(for: CGSize.self, of: { [layoutInputs, targetChatLayoutWidth] in layoutInputs.size(in: $0, width: targetChatLayoutWidth) }) { size in
            guard !holdsLayout, size.width > 0, size.height > 0 else { return }
            lastActiveLayoutSize = size
        }
        .onGeometryChange(for: DivisionRegionLayout.ChatFrames.self, of: { [layoutInputs, targetChatLayoutWidth] in layoutInputs.frames(in: $0, width: targetChatLayoutWidth) }) { frames in
            guard !holdsLayout, frames.composer.width > 0, frames.composer.height > 0 else { return }
            composerAvailableHeight = frames.composer.height
            tabletopIsActive = frames.isTabletop
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            keyboardIsVisible = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            keyboardIsVisible = false
        }
        .overlay(alignment: .top) {
            GitActionToastOverlay(state: gitToastState)
        }
        .accessibilityIdentifier("chat-detail:\(displayTitle)")
        .onChange(of: viewModel.pendingResourceChange) { previous, current in
            if previous?.title != nil && current == nil { viewModel.reconcileResourceTitle() }
        }
    }

    /// Talk's full screen covers the chat, whose bar it moves; the chat keeps its last layout so the two cannot
    /// resize each other every frame (TAL-2919).
    private var holdsLayout: Bool { holdsForegroundLayout || talkFullPresented }

    /// Talk's full screen, this chat's or the one beside it, owns the bar: every chat's own items step aside.
    private var talkHoldsBar: Bool { talkFullPresented || talk.fullScreenIsOnScreen }

    private var layoutInputs: ChatLayoutInputs {
        ChatLayoutInputs(
            holdsForegroundLayout: holdsLayout,
            lastActiveLayoutSize: lastActiveLayoutSize,
            divisionGeometry: divisionGeometry,
            divisionFramesForTesting: divisionFramesForTesting,
            layoutDirection: layoutDirection,
            keyboardIsVisible: keyboardIsVisible,
            ignoresVerticalDivisions: resizesChatPane
        )
    }

    private var hasVerticalDivision: Bool {
        !resizesChatPane && divisionGeometry?.divisions.contains { $0.height > $0.width } == true
    }

    private var resizesChatPane: Bool {
        (makePrimary != nil || secondaryChatIsBeside) && !(splitFilesInspector?.chatUsesFoldRegions ?? paneUsesFoldRegions)
    }

    /// The chat's session work and lifecycle, outside the companion page's wrap: the page's first split rebuilds only
    /// the chat's views, so it cannot cancel a first load and start another mid-run (TAL-1546).
    private func withLifecycle(_ chat: some View) -> some View {
        withStreamEvents(withPromptLifecycle(chat))
            .modifier(
                ChatDraftSyncModifier(
                    pendingAttachments: viewModel.attachmentCoordinator.composerAttachments,
                    composerSettings: currentComposerSettings,
                    voiceNote: viewModel.pendingVoiceDraft,
                    onAttachmentsChange: { syncDraftAttachments() },
                    onSettingsChange: syncDraftSettings,
                    onVoiceNoteChange: { note in
                        guard didHydrateDraft else { return }
                        draftStore.setVoiceNote(note, for: draftKey)
                    }
                )
            )
            .onReceive(NotificationCenter.default.publisher(for: .talariaReauthenticated)) { notification in
                guard notification.object as? URL == server else { return }
                Task { await loadMessages(appliesInitialFocus: false) }
            }
            .modifier(ChatLiveSync(viewModel: viewModel, talk: talk, server: server, sessionID: session.sessionId, onAPIError: onAPIError))
            .modifier(VisibleChatTracking(chat: .init(server: server, sessionID: session.sessionId), handoff: handoffTarget))
            .onChange(of: showsLiveActivityResponseExcerpts) {
                viewModel.setShowsLiveActivityResponseExcerpts(showsLiveActivityResponseExcerpts)
            }
            .onChange(of: viewModel.isViewingCachedData) { _, _ in
                if !viewModel.isViewingCachedData {
                    acknowledgeViewedCompletions()
                }
            }
            .onChange(of: TalariaCompletionStore.shared.completions) {
                scheduleCompletionAcknowledgement()
            }
    }

    private var handoffTarget: ChatHandoff? {
        // The primary chat owns Handoff, including when the second pane previews another chat.
        guard closeSecondary == nil, let sessionID = viewModel.streamCoordinatorSessionID else { return nil }
        return ChatHandoff(sessionID: sessionID, server: server)
    }

    // `withLifecycle`'s modifiers in three functions: one chain of them all took the type checker seconds (TAL-2470).
    private func withPromptLifecycle(_ chat: some View) -> some View {
        chat
        .onChange(of: viewModel.pendingActionCoordinator.clarificationPrompt?.requestID, initial: true) { _, requestID in
            guard requestID != nil else { return }
            clarificationPanelHeight = 320
            dismissKeyboard()
        }
        .onChange(of: viewModel.pendingActionCoordinator.connectionOperation?.opId, initial: true) { _, opID in
            guard opID != nil else { return }
            clarificationPanelHeight = 320
            dismissKeyboard()
        }
        // An approval leaves the keyboard alone: its answer is a button, and the user may be typing a follow-up.
        .onChange(of: viewModel.pendingActionCoordinator.approvalPrompt?.id, initial: true) { _, approvalID in
            guard approvalID != nil else { return }
            clarificationPanelHeight = 320
        }
        .onChange(of: viewModel.streamCoordinatorHasPendingPrompt) { wasWaiting, isWaiting in
            guard wasWaiting, !isWaiting else { return }
            Task { await AppIconBadge.shared.refresh() }
        }
        .task(id: didCompleteInitialAppearance) {
            await handleInitialAppearanceTask()
        }
        .task(id: viewModel.streamCoordinatorSessionID) { await viewModel.pendingActionCoordinator.refreshWithdrawal() }
        // TAL-1484: the server's unread position moves only on these reports, so every visit makes one.
        .task(id: viewModel.hasReadServerTranscript && scenePhase == .active) {
            guard viewModel.hasReadServerTranscript, scenePhase == .active,
                  (try? await Task.sleep(for: viewedDwell)) != nil else { return }
            viewModel.reportViewed()
        }
        .delayedStatus(viewModel.isSyncingTranscript, isVisible: $showsSyncingPill,
                       resetGeneration: viewModel.transcriptSyncPresentationGeneration)
    }

    private func withStreamEvents(_ chat: some View) -> some View {
        chat
            .onChange(of: scenePhase) {
                isNotificationOfferSceneActive = scenePhase == .active
                handleScenePhaseChange(scenePhase)
            }
            // A banner's Allow, Deny or Reply answered this chat's prompt outside it (TAL-1469).
            .onReceive(NotificationCenter.default.publisher(for: .talariaSessionNotificationArrived)) { notification in
                guard !(notification.object is SessionStartRefresh) else { return }
                Task { await viewModel.pendingActionCoordinator.refreshPendingPrompts() }
            }
            .onChange(of: viewModel.activeStreamID) { endedStreamID, _ in
                handleActiveStreamChange(endedStreamID: endedStreamID)
            }
            .onChange(of: viewModel.cacheFirstReconcileScrollToken) {
                // Open a brief snap window so the cache-first reconcile re-pin (and any
                // message-count auto-follow racing it) lands without an animated jump (#289).
                cacheFirstSnapUntil = Date().addingTimeInterval(0.35)
            }
            .onChange(of: viewModel.attachmentCoordinator.isUploadingAttachment) { _, isUploading in
                if !isUploading {
                    applyInitialComposerFocusPolicyIfNeeded()
                }
            }
            .onChange(of: viewModel.attachmentCoordinator.uploadAttachmentErrorMessage) { _, newValue in
                if newValue == nil {
                    applyInitialComposerFocusPolicyIfNeeded()
                }
            }
    }

    private func withVisibility(_ chat: some View) -> some View {
        withLifecycle(chat)
            .onDisappear {
                sessionStartGeneration &+= 1
                notificationOffer = nil
                sessionStartTask?.cancel()
                sessionStartTask = nil
                webLinkOpenTask?.cancel()
                webLinkOpenTask = nil
                completionAcknowledger.cancel(leavesChat: true)
                if didHydrateDraft { draftStore.setVoiceNote(viewModel.pendingVoiceDraft, for: draftKey) }
                flushDraftsBestEffort()
                activeStreamStatusRefreshTask?.cancel()
                activeStreamStatusRefreshTask = nil
                let chat = viewModel
                let modelContext = modelContext
                let draftStore = draftStore
                let draftKey = draftKey
                let sessionID = session.sessionId
                let sessionOpenTrace = sessionOpenTrace
                let talk = talk
                let release: @MainActor () -> Void = {
                    sessionOpenTrace?.leave(sessionID: sessionID)
                    // Only a real leave ends Talk mode: a fold's rebuilt navigation takes the chat, Talk and all, over.
                    if talk.isActive, talk.conversationID == ObjectIdentifier(chat) {
                        talk.fullScreenIsOnScreen = false
                        talk.end(.leftChat)
                    }
                    // Only a real leave: a view the navigation rebuilt keeps the queue live (TAL-850).
                    Task {
                        await chat.moveQueuedMessagesToDraft(in: draftStore, for: draftKey)
                        try? await draftStore.flush()
                    }
                    chat.reportViewedAgainIfReported()
                    chat.stopListening()
                    chat.voiceInput.stopBeforeSubmittingDraft()
                    chat.persistTranscript(modelContext: modelContext)
                    chat.suspendStreamForNavigation()
                    chat.cleanupPollingTasks()
                }
                // A view the navigation rebuilt for this chat takes it over without stopping it (TAL-1477).
                if let retained { retained.viewDidDisappear(release: release) } else { release() }
            }
            .onAppear {
                isNotificationOfferSceneActive = scenePhase == .active
                viewModel.showCachedComposerChoices()
                if let retained {
                    takesOverLiveChat = retained.viewDidAppear()
                }
                guard !takesOverLiveChat else {
                    // Its stream, polling and Listen never stopped; only this view's own stall check restarts.
                    if viewModel.activeStreamID != nil { handleActiveStreamChange() }
                    // A replaced editor that was focused hands its focus over; its selection follows (TAL-2565).
                    if composerCaret.handoff != nil {
                        if canFocusComposer { requestComposerFocusIfPossible() } else { composerCaret.discardHandoff() }
                    }
                    return
                }
                Task {
                    await viewModel.reconnectStreamIfNeeded(modelContext: modelContext)
                await viewModel.pendingActionCoordinator.refreshWithdrawal()

                    if viewModel.activeStreamID != nil {
                        handleActiveStreamChange()
                    }

                    if let lastError = viewModel.lastError {
                        onAPIError(lastError)
                    }
                }
            }
            .onChange(of: viewModel.responseCompletionHapticTrigger) {
                guard viewModel.responseCompletionHapticTrigger > 0 else { return }
                handleResponseCompletionSideEffects()
            }
    }

    private func reportFilesInspector() {
        splitFilesInspector?.reportSession(session, splitFilesInspector?.secondaryChat != nil ? retained : nil)
        splitFilesInspector?.reportShown(showsFilesInspector)
    }

    /// An existing chat whose first read has not finished: it shows loading, never the empty prompt (TAL-2564).
    private var awaitsInitialTranscript: Bool {
        loadsInitialMessages && !isInitialComposerFocusContentReady && !resumesLoadedChat
    }

    private var showsEmptyTranscript: Bool {
        // An unhydrated chat must not remove the stack's compose action while its messages load.
        !awaitsInitialTranscript
            && !viewModel.hasMessages && viewModel.pendingActionCoordinator.clarificationPrompt == nil && viewModel.activeStreamID == nil
    }

    private var chatWithToolbar: some View {
        #if DEBUG
        recordBodyEvaluation?(hasVerticalToolbar ? "toolbar.vertical" : "toolbar.horizontal")
        #endif
        // Erased to keep the body's stack small; see `chatWithNavigation` (TAL-2909).
        return AnyView(chatLayout
            .accessibilityHidden(talkHoldsBar)
            .onChange(of: showsEmptyTranscript,
                      initial: true) { _, isEmpty in splitFilesInspector?.reportEmptyTranscript(isEmpty) }
            .onChange(of: showsFilesInspector, initial: true) { splitFilesInspector?.reportShown(showsFilesInspector) }
            // A page coming back with the column's close claims the column's room once it has arrived (TAL-1540).
            .onChange(of: showsCompanionPage && !viewModel.companionFocus.isHidden && !companionPageIsSuspended
                        && slidingCompanionPage?.returns != true, initial: true) { _, needsRoom in
                splitFilesInspector?.reportCompanionPage(needsRoom)
            }
            .onAppear(perform: reportFilesInspector)
            .onChange(of: splitFilesInspector != nil) { reportFilesInspector() }
            .onChange(of: session) { reportFilesInspector() }
            .navigationDestination(isPresented: $showsFilesBrowser) {
                FileBrowserView(session: session, server: server, onAPIError: onAPIError)
            }
            // Two chats show their titles inline, so neither offers the bar a title.
            .navigationTitle(isSplitPane ? "" : displayTitle)
            .navigationBarBackButtonHidden(talkHoldsBar)
            .navigationBarTitleDisplayMode(.inline)
            // The bar never tracks the transcript's scroll view: clear over its soft edge, opaque otherwise (TAL-968, TAL-2829).
            .adaptiveNavigationBarBackground()
            // Talk mode's full screen and the edge it sees feed each other on the Duo: covering the chat moves its
            // bar, and a moved bar re-laid the cover's items, round and round until the watchdog killed the App
            // (TAL-2917). The chat ignores the edge while covered, except to give a full screen that opened before
            // the bar reported its first side, once; a new reader reads it afresh once uncovered.
            .background {
                Color.clear
                    .onToolbarVerticalEdge { edge in
                        if !talkFullPresented {
                            observedVerticalToolbarEdge = edge
                        } else if talkBarEdge == nil, let edge {
                            talkBarEdge = edge
                        }
                    }
                    .id(talkFullPresented)
            }
            .toolbarTitleMenu { if !isSplitPane, !talkHoldsBar { sessionMenuContent } }
            .toolbar {
                // The trailing chat of two owns the system bar; the leading one draws its copy of it.
                // Talk mode's full screen brings its own items to this bar.
                let actions = secondaryChatIsBeside || talkHoldsBar ? [] : chatActionButtons
                // Under Talk the title stays, unseen, so the bar keeps its height and the chat beneath never moves.
                if !isSplitPane {
                    ToolbarItem(placement: .principal) {
                        paneTitle.opacity(talkHoldsBar ? 0 : 1).allowsHitTesting(!talkHoldsBar)
                            .accessibilityHidden(talkHoldsBar)
                    }
                }
                // Native toolbar metadata stays current only when each item has a static identity.
                nativeChatToolbarItem(.chatMore, from: actions)
                nativeChatToolbarItem(.chatGoal, from: actions)
                nativeChatToolbarItem(.chatFiles, from: actions)
                nativeChatToolbarItem(.chatCompanionPage, from: actions)
                nativeChatToolbarItem(.chatScreen, from: actions)
                nativeChatToolbarItem(.chatGit, from: actions)
                nativeChatToolbarItem(.chatBackgroundTasks, from: actions)
                nativeChatToolbarItem(.chatQueuedMessages, from: actions)
                nativeChatToolbarItem(.chatMakePrimary, from: actions)
                nativeChatToolbarItem(.chatClose, from: actions)
                nativeChatToolbarItem(.dismissKeyboard, from: actions)
            })
    }

    @ToolbarContentBuilder
    private func nativeChatToolbarItem(_ identity: ToolbarAction, from actions: [ChatActionButton]) -> some ToolbarContent {
        if let action = actions.first(where: { $0.action == identity }) {
            if #available(iOS 27.1, *) {
                if identity == .dismissKeyboard { ToolbarSpacer(.flexible, placement: .topBarTrailing) }
                // Every chat item lets the bar infer its axis. A vertical preference on one item that a chat switch
                // inserts made the Duo's vertical bar grow a screen-sized glass before settling (TAL-2560).
                ToolbarItem(placement: .topBarTrailing) { chatActionView(action) }
                    .overflowPriority(identity, includesHorizontal: identity == .chatBackgroundTasks || identity == .chatQueuedMessages)
            } else {
                ToolbarItem(placement: .topBarTrailing) { chatActionView(action) }
            }
        }
    }

    /// A native bar item badges itself; the App-drawn copy of the bar draws the same count.
    @ViewBuilder
    private func chatActionView(_ action: ChatActionButton, isNative: Bool = true) -> some View {
        if let identifier = action.accessibilityIdentifier {
            action.content.accessibilityIdentifier(identifier)
        } else if let count = action.badgeCount {
            if isNative {
                action.content.badge(count)
            } else {
                action.content
                    .overlay(alignment: .topTrailing) {
                        if count > 0 {
                            Text(count, format: .number)
                                .font(.caption2.weight(.semibold).monospacedDigit())
                                .foregroundStyle(.white)
                                .padding(.horizontal, 4)
                                .frame(minWidth: 16, minHeight: 16)
                                .background(Capsule().fill(.red))
                                .accessibilityHidden(true)
                        }
                    }
                    .accessibilityValue(count > 0 ? Text(count, format: .number) : Text(""))
            }
        } else {
            action.content
        }
    }

    private var sessionContextMenu: SessionRowContextMenu? {
        if viewModel.hasSession, let sessionActions {
            SessionRowContextMenu(viewModel: sessionActions.viewModel, session: session, actions: sessionActions.actions)
        } else { nil }
    }

    private var canFindInChat: Bool {
        serverSupportsFind && transcriptMediaSessionID != nil && !viewModel.isViewingCachedData
    }

    /// Leave room for the matched text above the keyboard at the largest sizes.
    /// The editor stays mounted, with its draft and selection.
    private var hidesComposerWhileFinding: Bool {
        dynamicTypeSize.isAccessibilitySize && find != nil
    }

    private var visibleComposerHeight: CGFloat {
        hidesComposerWhileFinding ? 0 : composerHeight
    }

    private func openFindInChat() {
        guard canFindInChat, find == nil else { return }
        let bookmark = retained?.transcriptPositionController?.readingBookmark
        // The title action runs before the Find field changes the keyboard and viewport.
        if bookmark?.atBottom == false { followLatch.isFollowing = false }
        find = ChatFindPresentation(bookmark: bookmark)
    }

    @ViewBuilder
    private var sessionMenuContent: some View {
        if canFindInChat {
            Button(action: openFindInChat) {
                Label("Find in Chat", systemImage: "magnifyingglass")
            }
        }
        sessionContextMenu
    }

    @ViewBuilder
    private var paneTitle: some View {
        let title = ChatToolbarTitleLabel(title: displayTitle, subtitle: headerSubtitle)
        if sessionContextMenu != nil || canFindInChat {
            Menu { sessionMenuContent } label: { title }
                .accessibilityIdentifier("chat-session-actions-title")
        } else { title }
    }

    /// One action set drives the native toolbar and each split pane's vertical bar.
    private var chatActionButtons: [ChatActionButton] {
        var buttons: [ChatActionButton] = []
        func add<Button: View>(_ action: ToolbarAction, badgeCount: Int? = nil, accessibilityIdentifier: String? = nil, @ViewBuilder _ content: () -> Button) {
            buttons.append(ChatActionButton(action: action, content: AnyView(content()), badgeCount: badgeCount, accessibilityIdentifier: accessibilityIdentifier))
        }
        if (hasVerticalToolbar && sessionContextMenu != nil) || (canFindInChat && (hasVerticalToolbar || isSplitPane)) {
            add(.chatMore, accessibilityIdentifier: "chat-session-actions-more") {
                Menu { sessionMenuContent } label: { Label("More", systemImage: "ellipsis.circle") }
            }
        }
        if viewModel.hasSession, viewModel.hasActivatedGoalCommand {
            add(.chatGoal) { goalControlMenu }
        }
        if showsFilesButton, isSplitPane || !companionPageOffered {
            add(.chatFiles) { filesButton.disabled(viewModel.isViewingCachedData).accessibilityLabel("Files") }
        }
        if #available(iOS 27.1, *), companionPageOffered, !secondaryChatIsBeside {
            add(.chatCompanionPage) {
                Toggle(isOn: companionPageShown) { Label("Companion Page", systemImage: "sidebar.trailing") }
                    .toggleStyle(.button)
            }
        }
        if showsGitControls, viewModel.hasSession, gitAvailabilityViewModel.hasRepository {
            add(.chatGit) { gitActionsMenu }
        }
        if offersAgentScreen {
            add(.chatScreen, accessibilityIdentifier: "chat-open-screen") {
                Button(action: openAgentScreen) { Label("Screen", systemImage: "display") }
                    .keyboardShortcut("s", modifiers: [.command, .shift])
                    .help("Screen")
            }
        }
        if viewModel.showsBackgroundWorkEntry {
            add(.chatBackgroundTasks, badgeCount: viewModel.pinnedBackgroundTaskCount) {
                Button(action: backgroundTasksAction) { Label("Background tasks", systemImage: "square.3.layers.3d") }
            }
        }
        if queuedMessagesCount > 0 {
            add(.chatQueuedMessages, badgeCount: queuedMessagesCount) {
                Button(action: queuedMessagesAction) { Label("Queued messages", systemImage: "tray.full") }
            }
        }
        if let makePrimary {
            add(.chatMakePrimary, accessibilityIdentifier: "chat-secondary-make-primary") {
                Button(action: makePrimary) { Label("Make Primary", systemImage: "arrow.left.arrow.right") }
            }
        }
        if let closeSecondary {
            add(.chatClose, accessibilityIdentifier: "chat-secondary-close") {
                Button(action: closeSecondary) { Label("Close", systemImage: "xmark") }
            }
        }
        if hasVerticalToolbar, composerIsFocused {
            add(.dismissKeyboard, accessibilityIdentifier: "chat-hide-keyboard") {
                Button(action: dismissKeyboard) { Label("Hide Keyboard", systemImage: "keyboard.chevron.compact.down") }
            }
        }
        return buttons
    }

    private var offersAgentScreen: Bool {
        isScreenEnabled && !viewModel.isViewingCachedData && viewModel.screen?.available == true
    }

    private var offersTerminal: Bool {
        authManager?.canManageServer(on: server) == true
    }

    private func openAgentScreen() {
        guard offersAgentScreen, viewModel.hasSession else { return }
        presentPreviewRestoringComposerFocusIfNeeded { showsAgentScreen = true }
    }

    /// A wide chat, or one the split view widens for it, toggles the Files inspector beside it; a narrower one
    /// pushes the browser.
    private var filesButton: some View {
        Button {
            Task { await openFiles() }
        } label: {
            if isOpeningFiles {
                ProgressView().accessibilityLabel("Opening Files")
            } else {
                Label("Files", systemImage: "folder")
            }
        }
        .disabled(isOpeningFiles || stagingAttachmentBatches > 0)
    }

    private func openFiles() async {
        guard !isOpeningFiles else { return }
        isOpeningFiles = true
        defer { isOpeningFiles = false }
        guard await startPendingSession() else {
            if case .failed = sessionStart { sessionStart = nil }
            return
        }
        reportFilesInspector()
        dismissKeyboard()
        if splitFilesInspector?.widensChat == true, !secondaryChatIsBeside {
            isFilesInspectorPresented.toggle()
        } else {
            showsFilesBrowser = true
        }
    }

    private var isFilesInspectorPresented: Bool {
        get { splitFilesInspector?.isPresented.wrappedValue ?? false }
        nonmutating set { splitFilesInspector?.isPresented.wrappedValue = newValue }
    }

    /// Whether this chat shows Files beside it once it has the width. The companion page takes its place.
    private var showsFilesInspector: Bool {
        isFilesInspectorPresented && showsFilesButton && viewModel.hasSession && !companionPageOffered && !secondaryChatIsBeside
    }

    /// Whether the chat has a companion page to show beside it (TAL-1458): an iOS 27.1 arrangement at regular width,
    /// a session with a workspace, and a file the agent named.
    private var showsCompanionPage: Bool {
        guard #available(iOS 27.1, *), splitFilesInspector?.offersCompanionPage == true else { return false }
        return viewModel.hasSession && viewModel.selectedWorkspacePath != nil && viewModel.companionFocus.path != nil
    }

    /// Whether the companion page fits beside the chat: where the arrangement splits, as wide as tall. A page it could
    /// not split for would still narrow the chat's column, so it shows only there.
    private var companionPageFits: Bool {
        showsCompanionPage && RegularSplitLayout.splitsCompanionPage(width: arrangementSize.width, height: arrangementSize.height)
    }

    /// Whether the chat offers its companion page: where it fits, or would once the split hides its sidebar column, as
    /// it does for a page the reader shows (TAL-1539).
    private var companionPageOffered: Bool {
        showsCompanionPage && (companionPageFits || splitFilesInspector?.widensForCompanionPage == true)
    }

    /// Whether the companion page shows beside the chat: where it fits, unless the reader hid it (TAL-1539) or the
    /// sidebar column took its room (TAL-1540). A page coming back joins the arrangement under its sliding copy.
    private var companionPageIsBeside: Bool {
        companionPageFits && !viewModel.companionFocus.isHidden && !companionPageIsSuspended
            && slidingCompanionPage?.returns != false && !secondaryChatIsBeside
    }

    private var companionPageIsSuspended: Bool { splitFilesInspector?.companionPageIsSuspended == true }

    /// Whether the arrangement shows a page or chat beside this one, a fading page included.
    private var arrangementShowsSecondary: Bool {
        secondaryChatIsBeside || companionPageIsBeside || companionPageFadesOut
    }

    /// The chat block's width: the split's target, or the pane's own while the arrangement narrows it (TAL-1538). A block
    /// wider than its pane overflows the pane's leading edge and is clipped there. A page returning with the column's
    /// close takes its width from the target (TAL-1540).
    private var targetChatLayoutWidth: CGFloat? {
        // While the page's divider moves, the chat keeps its width and the page's edge passes over it (TAL-1541).
        if let companionPageDrag { return companionPageDrag.chatWidth }
        return arrangementShowsSecondary ? nil : splitTargetChatLayoutWidth.map { $0 - returningCompanionPageWidth }
    }

    /// The room a page sliding back in keeps at the chat's trailing edge.
    private var returningCompanionPageWidth: CGFloat {
        guard let slidingCompanionPage, slidingCompanionPage.returns else { return 0 }
        return slidingCompanionPage.width
    }

    /// One of two chats side by side: the leading chat with a secondary beside it, or that secondary.
    private var isSplitPane: Bool { makePrimary != nil || secondaryChatIsBeside }

    private var secondaryChatIsBeside: Bool {
        splitFilesInspector?.offersCompanionPage == true && splitFilesInspector?.secondaryChat != nil
            && RegularSplitLayout.splitsCompanionPage(width: arrangementSize.width, height: arrangementSize.height)
    }

    private var companionPageShown: Binding<Bool> {
        Binding(get: { !viewModel.companionFocus.isHidden && !companionPageIsSuspended }, set: { shown in
            // Only a page the column suspended needs the column's room back; a hidden one shows beside it as it is.
            if shown, companionPageIsSuspended { splitFilesInspector?.resumeCompanionPage() }
            viewModel.companionFocus.isHidden = !shown
        })
    }

    /// TAL-1540: on the turn before the sidebar column moves, a page the column suspends leaves the arrangement for one
    /// drawn in place over the chat's trailing edge, and a page it brings back waits past that edge.
    private func prepareSlidingCompanionPage(suspended: Bool) {
        // The page's share of the arrangement, measured or, before the column closes, the split's target.
        let arrangementWidth = max(arrangementSize.width, splitTargetChatLayoutWidth ?? 0)
        let width = arrangementWidth * RegularSplitLayout.clampedSplitShare(storedCompanionPageShare, width: arrangementWidth)
        if suspended {
            guard companionPageFits, !viewModel.companionFocus.isHidden, !secondaryChatIsBeside else { return }
            slidingCompanionPage = SlidingCompanionPage(width: width, returns: false)
        } else if showsCompanionPage, !viewModel.companionFocus.isHidden, splitFilesInspector?.sidebarColumnIsShown == true {
            slidingCompanionPage = SlidingCompanionPage(width: width, returns: true)
        } else {
            slidingCompanionPage = nil
        }
    }

    /// Where the sliding page sits from the pane's edge. One leaving sits just past the chat's new width from the leading
    /// edge, and one coming back waits past the trailing edge until the column closes. Either way it holds its place in
    /// the pane's final layout, so UIKit's move of the pane carries it in the column's own frames, and Reduce Motion's
    /// jump with it.
    private var slidingCompanionPageOffset: CGFloat {
        guard let slidingCompanionPage else { return 0 }
        if !slidingCompanionPage.returns { return splitTargetChatLayoutWidth ?? (arrangementSize.width - slidingCompanionPage.width) }
        return splitFilesInspector?.sidebarColumnIsShown == true ? slidingCompanionPage.width : 0
    }

    /// While a page leaves, the chat keeps to the pane's leading edge, which carries it beside the opening column. While the
    /// page's divider moves, it keeps there under the page's edge.
    private var chatFollowsLeadingEdge: Bool { slidingCompanionPage?.returns == false || companionPageDrag != nil }

    /// TAL-1541: the reader's share for the page in this posture.
    private var storedCompanionPageShare: CGFloat {
        get { splitFilesInspector?.chatUsesFoldRegions == true ? companionPageBookPoseShare : companionPageLandscapeShare }
        nonmutating set {
            if splitFilesInspector?.chatUsesFoldRegions == true { companionPageBookPoseShare = newValue } else { companionPageLandscapeShare = newValue }
        }
    }

    /// The page's share of the arrangement as shown: the drag's while one moves the divider, clamped to the arrangement.
    private var companionPageShare: CGFloat {
        RegularSplitLayout.clampedSplitShare(companionPageDrag?.share ?? storedCompanionPageShare, width: arrangementSize.width)
    }

    /// The divider follows the finger; the chat snaps to its new width once, as the finger lifts. A cancelled drag leaves
    /// the page as it was.
    private func dragCompanionPage(_ state: UIGestureRecognizer.State, widening: CGFloat) {
        switch state {
        case .began, .changed:
            let width = max(1, arrangementSize.width)
            var drag = companionPageDrag ?? CompanionPageDrag(startShare: companionPageShare, chatWidth: lastActiveLayoutSize.width)
            drag.share = RegularSplitLayout.clampedSplitShare(drag.startShare + widening / width, width: width)
            companionPageDrag = drag
        case .ended:
            if let companionPageDrag { storedCompanionPageShare = companionPageDrag.share }
            companionPageDrag = nil
        default:
            companionPageDrag = nil
        }
    }

    private func stepCompanionPage(by delta: CGFloat) {
        storedCompanionPageShare = RegularSplitLayout.clampedSplitShare(companionPageShare + delta, width: arrangementSize.width)
    }

    /// Once the column has moved, a page that left is gone and one that came back leaves its place to the arrangement.
    private func settleSlidingCompanionPage() {
        guard let sliding = slidingCompanionPage, (splitFilesInspector?.sidebarColumnIsShown == true) != sliding.returns
        else { return }
        func finish() {
            guard slidingCompanionPage?.id == sliding.id else { return }
            if sliding.returns { companionPageOpacity = 1 }
            slidingCompanionPage = nil
        }
        guard !reduceMotion else { return finish() }
        // ponytail: twice the fold's duration, which its spring settles within, rather than UIKit's own completion.
        DispatchQueue.main.asyncAfter(deadline: .now() + 2 * SessionListMotion.foldDuration, execute: finish)
    }

    /// The page fades in shortly after it is inserted; one still fading out turns back from where it is.
    private func fadeInCompanionPage() {
        guard companionPageIsBeside else { return }
        let returns = companionPageFadesOut
        companionPageFadesOut = false
        guard let animation = ChatMotion.companionPage(reduceMotion: reduceMotion) else { return companionPageOpacity = 1 }
        withAnimation(returns ? animation : animation.delay(0.12)) { companionPageOpacity = 1 }
    }

    /// A hidden page fades out before it leaves; one the chat can no longer split for (a fold or rotation) leaves at once.
    private func fadeOutCompanionPage() {
        // A page the column suspends slides out instead (TAL-1540).
        guard companionPageFits, companionPageOpacity > 0, !companionPageIsSuspended, let animation = ChatMotion.companionPage(reduceMotion: reduceMotion) else {
            companionPageOpacity = 0
            companionPageFadesOut = false
            return
        }
        companionPageFadesOut = true
        withAnimation(animation) { companionPageOpacity = 0 } completion: { companionPageFadesOut = false }
    }

    /// The chat with its companion page beside it where the arrangement can split, and alone where it cannot (portrait,
    /// or closed to the iPhone Duo's outer display). The arrangement wraps the chat only while it splits: one in a split
    /// view's column, even one allowing no split, reloads the keyboard on every layout pass once the composer has focus.
    @ViewBuilder
    private func withCompanionPage(_ chat: some View) -> some View {
        if #available(iOS 27.1, *), splitFilesInspector?.offersCompanionPage == true {
            Group {
                if arrangementShowsSecondary {
                    ArrangementView {
                        chat
                    } secondary: {
                        if secondaryChatIsBeside, let secondaryChat = splitFilesInspector?.secondaryChat {
                            secondaryChat
                        } else {
                            ChatCompanionPage(viewModel: viewModel, session: session, server: server, onAPIError: onAPIError,
                                              preview: companionPagePreview)
                                .toolResultActions(of: self)
                                // Reduce Motion shows the page on its first frame.
                                .opacity(reduceMotion ? 1 : companionPageOpacity)
                                .overlay(alignment: .leading) {
                                    CompanionPageDivider(share: companionPageShare,
                                                         onPan: { dragCompanionPage($0, widening: $1) },
                                                         onStep: stepCompanionPage(by:),
                                                         onReset: { storedCompanionPageShare = CompanionPageDivider.defaultShare })
                                        .frame(width: 44)
                                        // Centred on the page's edge.
                                        .alignmentGuide(.leading) { $0.width / 2 }
                                }
                                .splitArrangementLayoutRatio(companionPageShare)
                        }
                    }
                    .arrangementViewStyle(ResizableChatArrangementStyle(isChatSplit: secondaryChatIsBeside,
                        keepsFoldRegions: splitFilesInspector?.chatUsesFoldRegions ?? false,
                        fraction: splitFilesInspector?.chatSplitFraction ?? .constant(0.5)))
                } else {
                    chat
                }
            }
            .overlay(alignment: chatFollowsLeadingEdge ? .leading : .trailing) {
                if let slidingCompanionPage {
                    // Its controls leave the bar with the suspension and return with the arrangement's page.
                    ChatCompanionPage(viewModel: viewModel, session: session, server: server, onAPIError: onAPIError,
                                      preview: companionPagePreview, showsControls: false)
                        .toolResultActions(of: self)
                        .frame(width: slidingCompanionPage.width)
                        .background(Color(uiColor: .systemBackground))
                        .offset(x: slidingCompanionPageOffset)
                }
            }
            // Outside the branch the suspension switches, so the page's slide starts on the very update that switches it.
            .onChange(of: companionPageIsSuspended) { _, suspended in prepareSlidingCompanionPage(suspended: suspended) }
            .onChange(of: splitFilesInspector?.sidebarColumnIsShown) { settleSlidingCompanionPage() }
            .onChange(of: companionPageIsBeside, initial: true) { _, isBeside in
                if isBeside { fadeInCompanionPage() } else { fadeOutCompanionPage() }
            }
            .onGeometryChange(for: CGSize.self, of: { [holdsLayout, arrangementSize] in
                holdsLayout && arrangementSize != .zero ? arrangementSize : $0.sizeIncludingSafeArea
            }) { size in
                guard !holdsLayout, size.width > 0, size.height > 0 else { return }
                arrangementSize = size
            }
            .onGeometryChange(for: CGFloat.self, of: { $0.safeAreaInsets.trailing }) { verticalBarWidth = $0 }
        } else {
            chat
        }
    }

    @ViewBuilder
    private func withSidebarChatDrop(_ chat: some View) -> some View {
        // Empty registered types still alter native toolbar presentation; omit the modifier where splits cannot fit.
        if splitFilesInspector?.chatDropIsEnabled == true {
            let _ = sidebarChatDrop.hover = { splitFilesInspector?.onChatDropHover($0) }
            let _ = sidebarChatDrop.drop = { splitFilesInspector?.onChatDrop?($0) ?? false }
            chat.onDrop(of: [SidebarChatDrag.type], delegate: sidebarChatDrop)
                .environment(\.sidebarChatDropDelegate, sidebarChatDrop)
        } else {
            chat
        }
    }

    /// Each of two chats titles itself inline. The trailing chat's actions stay in the system bar; one window has one,
    /// so the leading chat draws a copy of it at its outer edge, with the same actions in the same order.
    @ViewBuilder
    private var presentedChat: some View {
        if isSplitPane {
            HStack(alignment: .top, spacing: 0) {
                if secondaryChatIsBeside, hasVerticalToolbar { paneActionBar(axis: .vertical) }
                VStack(spacing: 0) {
                    HStack(spacing: 12) {
                        if secondaryChatIsBeside, !hasVerticalToolbar { paneActionBar(axis: .horizontal) }
                        paneTitle.frame(maxWidth: .infinity)
                    }
                    .frame(minHeight: 52)
                    .padding(.horizontal, 12)
                    chatWithToolbar
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        } else {
            chatWithToolbar
        }
    }

    private func paneActionBar(axis: Axis) -> some View {
        let actions = chatActionButtons
        let layout = axis == .vertical ? AnyLayout(VStackLayout(spacing: 4)) : AnyLayout(HStackLayout(spacing: 4))
        let items = layout {
            ForEach(actions) { action in
                chatActionView(action, isNative: false).frame(minWidth: 44, minHeight: 44)
            }
        }
        // A bar too long for the pane scrolls rather than dropping actions.
        return AdaptiveGlassContainer {
            ViewThatFits(in: axis == .vertical ? .vertical : .horizontal) {
                items
                ScrollView(axis == .vertical ? .vertical : .horizontal) { items }
                    .scrollIndicators(.hidden)
            }
            .padding(4)
            .adaptiveGlass(in: Capsule())
        }
        .labelStyle(.iconOnly)
        .buttonStyle(.borderless)
        .tint(.primary)
        .padding(axis == .vertical ? 6 : 0)
        .frame(width: axis == .vertical ? min(72, max(56, verticalBarWidth)) : nil)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-pane-actions")
    }

    private var focusedFindAction: (() -> Void)? {
        guard canFindInChat, makePrimary == nil else { return nil }
        return { openFindInChat() }
    }

    private var chatWithFindCommands: some View {
        // Erased to keep the body's stack small; see `chatWithNavigation` (TAL-2909).
        AnyView(chatWithSheets)
            .focusedSceneValue(\.talariaFindInChat, focusedFindAction)
            .task(id: server) {
                let supportsFind = (try? await viewModel.client.health())?.sessionFind == true
                guard !Task.isCancelled else { return }
                serverSupportsFind = supportsFind
            }
            .onChange(of: transcriptMediaSessionID) { find = nil }
    }

    var body: some View {
#if DEBUG
        let _ = recordBodyEvaluation?("chat")
        // Keep invalidation reasons in XCTest's console when this test-only probe is installed.
        let _ = recordBodyEvaluation == nil ? () : Self._printChanges()
#endif
        chatWithFindCommands
            .alert(item: $gitAlert, content: gitAlertPresentation)
            .background {
                Color.clear.frame(width: 0, height: 0)
                    .alert(item: $notificationOffer, content: notificationOfferPresentation)
            }
            .sheet(isPresented: $showsGoalSheet) {
                GoalSubmissionSheet(
                    goalDraft: $goalDraft,
                    isSubmitting: viewModel.isSubmittingGoal,
                    onSubmit: { submittedGoal in
                        Task { await submitGoalDraft(submittedGoal) }
                    }
                )
            }
            .sheet(isPresented: $showEditSheet, onDismiss: { isEditSheetOnScreen = false }) {
                EditMessageSheet(
                    originalText: editContext?.copyText ?? "",
                    editDraft: $editDraft,
                    onSubmit: {
                        if let context = editContext {
                            Task { await submitEdit(context) }
                        }
                    }
                )
            }
            .onChange(of: viewModel.modelSwitchConfirmation?.id, initial: true) {
                // UIKit can present the warning only after the model sheet finishes dismissing.
                modelSwitchAlert = isModelPickerOnScreen ? nil : viewModel.modelSwitchConfirmation
            }
            .background {
                // A warning's identity can change during dismissal. Keep its item presenter separate from Git's.
                Color.clear
                    .frame(width: 0, height: 0)
                    .alert(item: $modelSwitchAlert, content: modelSwitchAlertPresentation)
            }
            .alert(
                "Discard Later Messages?",
                isPresented: deepTruncateConfirmationIsPresented,
                presenting: viewModel.deepTruncateConfirmation
            ) { confirmation in
                Button("Cancel", role: .cancel) {
                    viewModel.cancelDeepTruncate()
                }
                Button(
                    confirmation.action == .regenerate
                        ? String(localized: "Discard & Regenerate")
                        : String(localized: "Discard & Edit"),
                    role: .destructive
                ) {
                    ChatHaptics.destructiveConfirmationAccepted(isEnabled: isHapticsEnabled)
                    Task { await submitDeepTruncate(confirmation) }
                }
            } message: { confirmation in
                Text(deepTruncateWarningMessage(confirmation))
            }
            .alert(
                "Clear this conversation?",
                isPresented: clearConversationIsPresented
            ) {
                Button("Cancel", role: .cancel) {
                    viewModel.cancelClearConversation()
                }
                Button("Clear", role: .destructive) {
                    ChatHaptics.destructiveConfirmationAccepted(isEnabled: isHapticsEnabled)
                    Task {
                        await viewModel.confirmClearConversation()
                        if let lastError = viewModel.lastError { onAPIError(lastError) }
                    }
                }
            } message: {
                Text("Messages are removed from the server for every device.")
            }
            .alert(
                "Start New Session?",
                isPresented: $showProfileNewSessionConfirmation
            ) {
                Button("Cancel", role: .cancel) {
                    pendingProfileSelection = nil
                }
                Button("Start New Session", action: openPendingProfileChat)
            } message: {
                Text(profileSwitchWarningMessage)
            }
            .messageAlert("Message Action Failed", message: viewModel.messageActionErrorMessage) {
                viewModel.clearMessageActionError()
            }
    }

    // The body's modifiers in three properties: one chain of them all took the type checker seconds (TAL-2470).
    // Each modifier stack-allocates a copy of the whole view it wraps, and the chat holds copies of this 7 KB view, so
    // the chain overflowed the iPhone's 1 MB main stack at launch; `AnyView` boxes the chat on the heap (TAL-2909).
    private var chatWithNavigation: some View {
        // This chat's Talk full screen covers the whole arrangement, a chat beside it included; under the other
        // chat's, this pane goes blank and inert (TAL-2919).
        withVisibility(AnyView(withSidebarChatDrop(withCompanionPage(
            presentedChat.overlay { talkBesideCover }.accessibilityHidden(talkHoldsBar)
        ).overlay { talkFullScreen })))
            .onChange(of: splitFilesInspector?.secondaryChat != nil) { wasOpen, isOpen in
                if wasOpen && !isOpen { viewModel.companionFocus.isHidden = false }
                reportFilesInspector()
            }
            .environment(\.retryPendingAttachment) { id in Task { await viewModel.attachmentCoordinator.retryPendingAttachment(id: id) } }
            .navigationDestination(item: $forkedSession) { session in
                // A fork opens in the same column, so the same split view makes room for its Files.
                ChatView(session: session, server: server, onAPIError: onAPIError,
                         sessionListOwner: sessionActions?.viewModel, splitFilesInspector: splitFilesInspector)
            }
            .navigationDestination(isPresented: decisionReviewIsPresented) {
                if let openedDecisionReviewID {
                    DecisionReviewView(reviewID: openedDecisionReviewID, server: server, onAPIError: onAPIError)
                }
            }
            .navigationDestination(isPresented: terminalIsPresented) {
                if let openedTerminal {
                    TerminalOutputView(model: openedTerminal)
                }
            }
            .navigationDestination(item: $openedCodeBlockPreview) { preview in
                CodeBlockPreviewView(preview: preview, client: viewModel.client)
            }
            .onChange(of: offersTerminal) { _, offered in
                if !offered { openedTerminal = nil }
            }
            .onChange(of: openedCodeBlockPreview) { _, preview in
                if preview == nil { restoreComposerFocusAfterPreviewIfNeeded() }
            }
            .onChange(of: forkedSession) { _, fork in
                if fork == nil { reportFilesInspector() }
            }
            .onReceive(NotificationCenter.default.publisher(for: .talariaSessionRemovalsChanged)) { notification in
                guard let owner = sessionActions?.viewModel, notification.object as? SessionListViewModel === owner,
                      let ids = notification.userInfo?[SessionListViewModel.removalSessionIDsKey] as? Set<String> else { return }
                reconcileRemovedFork(ids)
            }
    }

    // MARK: - Talk mode (TAL-1474)

    private var talk: TalkModeController { injectedTalk ?? .shared }
    private var isTalkHere: Bool { talk.isActive && talk.conversationID == ObjectIdentifier(viewModel) }
    private var talkShowsStrip: Bool { isTalkHere && talk.size == .strip && !talk.isPausedForAttention }
    private var talkWantsFull: Bool { isTalkHere && talk.showsFullScreen }

    /// The Talk button's action; a chat showing cached data offers none.
    private var talkEntry: (() -> Void)? {
        if viewModel.isViewingCachedData { return nil }
        return { startTalkMode() }
    }

    private func startTalkMode() {
        let capture = viewModel.talkVoiceInput
        capture.apiClient = viewModel.client
        capture.providerPreference = ComposerSTTProviderPreference(rawValue: talkSTTPreferenceRawValue) ?? .defaultValue
        let generation = sessionStartGeneration
        if needsSessionStart { viewModel.talkWaitForSession = { await startPendingSession() } }
        else { viewModel.talkWaitForSession = nil }
        viewModel.talkRunStarted = {
            onConversationStarted()
            considerNotificationOffer(after: .composer, generation: generation)
        }
        composerIsFocused = false
        talk.start(in: viewModel, recognizer: injectedTalkRecognizer ?? scriptedTalkCapture ?? capture)
    }

    /// The UI fixture's Talk walkthrough speaks through a script; the App's capture everywhere else.
    private var scriptedTalkCapture: (any TalkRecognizing)? {
        #if DEBUG
        UITestTalkFixture.isActive ? UITestScriptedTalkCapture.shared : nil
        #else
        nil
        #endif
    }

    /// The full screen comes in on its own fade and rise rather than the cover's slide, and fades out before it goes:
    /// the cover is presented and dismissed without animation, and its content animates in once it is on screen.
    /// A view that appears with Talk already full, as a fold rebuilds the navigation, shows it at once (TAL-2920).
    private func talkFullScreenChanged(wantsFull: Bool, appearing: Bool) {
        var instant = Transaction()
        instant.disablesAnimations = true
        if wantsFull {
            if talkFullPresented {
                // Back to full while the full screen was still fading out: it fades in again.
                talkFullShown = true
                return
            }
            talkBarEdge = observedVerticalToolbarEdge
            if appearing { talkFullShown = true }
            withTransaction(instant) { talkFullPresented = true }
        } else if talkFullPresented {
            talkFullShown = false
            Task {
                try? await Task.sleep(for: TalkModeEntrance.longest)
                guard !talkWantsFull else { return }
                withTransaction(instant) { talkFullPresented = false }
            }
        }
    }

    private func talkActivityChanged(wasHere: Bool, isHere: Bool) {
        guard wasHere, !isHere, let message = talk.endReason?.errorMessage else { return }
        viewModel.showNotice(message, level: .error)
    }

    /// Talk's full screen in the chat beside this one: this pane is a blank, inert background under it.
    @ViewBuilder
    private var talkBesideCover: some View {
        if talk.fullScreenIsOnScreen, !talkFullPresented {
            Color(.systemBackground).ignoresSafeArea()
        }
    }

    /// Drawn over the chat inside its own navigation, not presented: its items take the chat's bar, so the Duo has
    /// one bar. A cover brought a second bar whose moves re-laid the chat beneath, which rebuilt the cover and moved
    /// the bar back, every frame until the watchdog killed the App (TAL-2919).
    @ViewBuilder
    private var talkFullScreen: some View {
        if talkFullPresented {
            TalkModeFullScreen(talk: talk, title: displayTitle, subtitle: headerSubtitle, accentHex: talkAccentHex,
                               hinge: windowHingeStatus, barEdge: talkBarEdge)
                .environment(\.talkModeIsShown, talkFullShown)
                // ponytail: a short wait for the first layout; SwiftUI has no "laid out" hook to fade in on instead.
                .task { try? await Task.sleep(for: .milliseconds(50)); talkFullShown = true }
        }
    }

    private var chatWithSheets: some View {
        chatWithNavigation
            .onChange(of: talkWantsFull, initial: true) { previous, wantsFull in
                talkFullScreenChanged(wantsFull: wantsFull, appearing: previous == wantsFull)
            }
            .onChange(of: talkFullPresented) { _, presented in talk.fullScreenIsOnScreen = presented }
            .onChange(of: isTalkHere) { wasHere, isHere in talkActivityChanged(wasHere: wasHere, isHere: isHere) }
            .task {
                guard voiceStart == .talkMode, !didAutoStartTalk else { return }
                didAutoStartTalk = true
                startTalkMode()
            }
            .sheet(isPresented: $showsAgentScreen, onDismiss: restoreComposerFocusAfterPreviewIfNeeded) {
                if let id = viewModel.streamCoordinatorSessionID {
                    AgentScreenView(client: viewModel.client, sessionID: id)
                }
            }
            .onChange(of: isScreenEnabled) { _, enabled in
                if !enabled { showsAgentScreen = false }
            }
            .fullScreenCover(item: $selectableResponseText) { selectableText in
                SelectableTextPresentationView(selection: selectableText)
            }
            .sheet(item: $attachmentPreviewItem) { item in
                ChatAttachmentPreviewView(
                    session: session,
                    server: server,
                    item: item,
                    onAPIError: onAPIError
                )
            }
            .onChange(of: attachmentPreviewItem == nil) { _, isDismissed in
                if isDismissed {
                    restoreComposerFocusAfterPreviewIfNeeded()
                }
            }
            .sheet(item: $transcriptMediaPreviewItem, onDismiss: openPendingReportLink, content: transcriptMediaPreviewView)
            .sheet(item: $openedFileLink, content: fileLinkSheet)
            .sheet(item: $openedWebPage) { page in
                InAppSafariView(url: page.url).ignoresSafeArea()
            }
            .sheet(item: $activeGitSheet, content: gitSheet)
            .sheet(isPresented: $showsQueuedMessagesSheet) {
                QueuedMessagesSheet(
                    previews: viewModel.queuedMessagePreviews,
                    admissions: viewModel.ownerAttachment?.admissions ?? [],
                    canActOnAdmissions: !viewModel.isViewingCachedData && viewModel.ownerActionAdmissionID == nil,
                    onSendNow: { id in Task { await viewModel.sendQueuedMessageNow(id: id) } },
                    onEdit: { id in
                        showsQueuedMessagesSheet = false
                        viewModel.editQueuedMessage(id: id)
                    },
                    onRemove: { id in Task { await viewModel.removeQueuedMessage(id: id) } },
                    onAdmissionAction: { action, admission in
                        // Retry's text returns to the composer, so the sheet steps aside for it.
                        if action == .retry { showsQueuedMessagesSheet = false }
                        Task { await viewModel.performOwnerAction(action, on: admission, modelContext: modelContext) }
                    }
                )
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
            .sheet(isPresented: $showsBackgroundWorkSheet, onDismiss: { focusedBackgroundTaskID = nil }) {
                BackgroundWorkSheet(
                    tasks: viewModel.backgroundSheetTasks(focusing: focusedBackgroundTaskID),
                    focusedTaskID: focusedBackgroundTaskID,
                    ownerWork: viewModel.backgroundOwnerWork,
                    delegationSummary: viewModel.backgroundDelegationSummary,
                    loadResult: { await viewModel.backgroundResult(taskID: $0) },
                    dismiss: { await viewModel.dismissBackgroundTask(taskID: $0) },
                    stop: { await viewModel.stopBackgroundTask(taskID: $0) },
                    steer: { await viewModel.steerBackgroundTask(taskID: $0, text: $1) }
                )
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
            .sheet(item: $turnDiffPresentation, content: turnDiffSheet)
            // TAL-887: the Agent's password-manager prompt; it closes when the server's queue moves on. One this viewer
            // cannot answer (TAL-1969) may also be closed here.
            .sheet(item: Binding(
                get: { viewModel.pendingActionCoordinator.vaultPrompt.flatMap { $0.id == closedVaultPromptID ? nil : $0 } },
                set: { if $0 == nil, viewModel.pendingActionCoordinator.vaultPrompt?.pending.vault?.canAnswer == false { closedVaultPromptID = viewModel.pendingActionCoordinator.vaultPrompt?.id } }
            )) { prompt in
                if let vault = prompt.pending.vault {
                    VaultPromptSheet(
                        vault: vault,
                        isResponding: viewModel.pendingActionCoordinator.isRespondingToClarification,
                        errorMessage: viewModel.pendingActionCoordinator.clarificationErrorMessage,
                        onRespond: { values in
                            Task { await viewModel.pendingActionCoordinator.respondToVaultPrompt(values, promptID: prompt.id) }
                        },
                        onClose: { closedVaultPromptID = prompt.id }
                    )
                }
            }
    }

    @ViewBuilder
    private var listenPlaybackBar: some View {
        if viewModel.showsListenPlaybackBar {
            ListenPlaybackBar(
                phase: viewModel.listenPlaybackPhase,
                displayTime: viewModel.listenPlaybackDisplayTime,
                duration: viewModel.listenPlaybackDuration,
                speed: viewModel.listenPlaybackSpeed,
                onTogglePlayPause: {
                    viewModel.toggleListenPlaybackPlayPause()
                },
                onStop: {
                    viewModel.stopListening()
                },
                onScrub: { time in
                    viewModel.scrubListenPlayback(to: time)
                },
                onScrubbingChanged: { isScrubbing in
                    viewModel.setListenPlaybackScrubbing(isScrubbing)
                },
                onSpeedChange: { speed in
                    viewModel.setListenPlaybackSpeed(speed)
                }
            )
            .transition(ChatMotion.disclosureTransition(reduceMotion: reduceMotion))
        }
    }

    private var gitWriteAvailability: GitWriteAvailability {
        GitWriteAvailability(
            isStreaming: viewModel.activeStreamID != nil,
            isViewingCachedData: viewModel.isViewingCachedData
        )
    }

    @ViewBuilder
    private func gitSheet(_ sheet: ActiveGitSheet) -> some View {
        switch sheet {
        case .changes:
            GitWorkspaceView(session: session, server: server, onAPIError: onAPIError)
        case .commit:
            GitCommitView(
                session: session,
                server: server,
                writesDisabled: gitWriteAvailability.writesDisabled,
                onAPIError: onAPIError,
                onCommitted: {
                    Task { await gitAvailabilityViewModel.refreshAfterExternalMutation() }
                }
            )
        }
    }

    @ViewBuilder
    private func turnDiffSheet(_ presentation: TurnDiffPresentation) -> some View {
        switch presentation {
        case .turnFiles(let files):
            GitTurnDiffSheet(session: session, server: server, files: files, onAPIError: onAPIError)
        case .file(let file):
            GitDiffView(session: session, server: server, file: file, onAPIError: onAPIError)
        }
    }

    private var gitActionsMenu: some View {
        GitActionsMenuButton(
            presentation: GitToolbarPresentation(
                hasRepository: gitAvailabilityViewModel.hasRepository,
                isLoading: gitAvailabilityViewModel.isLoading || gitAvailabilityViewModel.isStatusLoading,
                info: gitAvailabilityViewModel.gitInfo,
                status: gitAvailabilityViewModel.status,
                statusFailed: gitAvailabilityViewModel.statusError != nil
            ),
            isEnabled: !viewModel.isViewingCachedData,
            fetchDisabled: gitWriteAvailability.fetchDisabled,
            writesDisabled: gitWriteAvailability.writesDisabled,
            isRunningAction: gitAvailabilityViewModel.isRunningGitAction,
            onTap: {
                HapticButtonHaptics.tap(isEnabled: isHapticsEnabled)
            },
            onChanges: {
                activeGitSheet = .changes
            },
            onStageEdit: {
                activeGitSheet = .commit
            },
            onCommit: {
                Task { await performQuickCommit(push: false) }
            },
            onCommitAndPush: {
                Task { await performQuickCommit(push: true) }
            },
            onFetch: {
                Task { await performGitRemoteAction(.fetch) }
            },
            onPull: {
                gitAlert = .confirmRemote(.pull)
            },
            onPush: {
                gitAlert = .confirmRemote(.push)
            }
        )
    }

    /// Whether the turn-end git surfaces may show at all: the Git Actions setting is on, this
    /// is a git workspace, and the latest message is a finished assistant turn.
    private var turnGitSurfaceVisibility: ChatTurnGitSurfaceVisibility {
        ChatTurnGitSurfaceVisibility(
            settingEnabled: showsGitControls,
            hasRepository: gitAvailabilityViewModel.hasRepository,
            isStreaming: viewModel.activeStreamID != nil,
            latestMessageRole: latestTranscriptMessageRole
        )
    }

    /// Inputs for the inline "Commit & Push" button shown under the latest assistant turn.
    /// Shown only when the turn-end git surfaces are visible and there is something to commit
    /// (or a commit is in flight).
    private var inlineCommitContext: ChatInlineCommitContext? {
        guard turnGitSurfaceVisibility.isVisible,
              gitAvailabilityViewModel.hasCommittableChanges || gitAvailabilityViewModel.isCommitting
        else { return nil }
        return ChatInlineCommitContext(
            runningPhase: gitAvailabilityViewModel.commitPhase,
            isDisabled: gitWriteAvailability.writesDisabled
        )
    }

    /// Turn-end "File changes" recap card for the latest assistant turn (#316). Shown only
    /// when the turn-end git surfaces are visible (status has refreshed) and the server says
    /// the latest turn changed files; its scene sits on the turn's last assistant row.
    private var turnChangesRecapSummary: TurnFileChangeSummary? {
        guard turnGitSurfaceVisibility.isVisible else { return nil }
        let summary = TurnFileChangeAggregator.summarize(
            changes: transcriptMessages.last?.message.activityScene?.fileChanges ?? [],
            status: gitAvailabilityViewModel.status
        )
        return summary.hasChanges ? summary : nil
    }

    /// Present the per-turn diff sheet for every changed file the turn has a status match
    /// for. No-op when there is nothing diffable yet (e.g. status still refreshing).
    private func presentTurnDiff(for summary: TurnFileChangeSummary?) {
        let files = summary?.diffFiles ?? []
        guard !files.isEmpty else { return }
        presentTurnDiff(.turnFiles(files))
    }

    /// TAL-1478: the turn's changes open on the companion page while it shows beside the chat, in the sheet otherwise.
    private func presentTurnDiff(_ presentation: TurnDiffPresentation) {
        guard companionPageIsBeside else { return turnDiffPresentation = presentation }
        switch presentation {
        case .turnFiles(let files):
            viewModel.showOnCompanionPage(.turnChanges(files, opened: nil))
        case .file(let file):
            viewModel.showOnCompanionPage(.turnChanges(turnChangesRecapSummary?.diffFiles ?? [file], opened: file))
        }
    }

    @MainActor
    private func performQuickCommit(push: Bool) async {
        guard !gitAvailabilityViewModel.isCommitting else { return }

        let branch = gitAvailabilityViewModel.currentBranchName
        gitToastState.showProgress(GitActionProgress(
            title: GitCommitPhase.generatingMessage.progressTitle,
            subtitle: branch
        ))

        let outcome = await gitAvailabilityViewModel.quickCommit(push: push) { phase in
            gitToastState.showProgress(GitActionProgress(
                title: phase.progressTitle,
                subtitle: gitAvailabilityViewModel.currentBranchName
            ))
        }

        switch outcome {
        case .success(let result):
            var detailLines: [String] = []
            if let sha = result.shortSHA { detailLines.append(String(localized: "Commit \(sha)")) }
            if result.truncatedMessage { detailLines.append(String(localized: "Diff was large; message may be partial.")) }
            if let pushError = result.pushFailureMessage {
                // The commit landed but the requested push failed — report partial success
                // so the user knows the local commit is safe and only the push needs retrying.
                detailLines.append(String(localized: "Push failed: \(pushError)"))
            }
            gitToastState.showSuccess(GitActionSuccess(
                title: result.pushFailureMessage != nil
                    ? String(localized: "Committed — push failed")
                    : (result.didPush ? String(localized: "Commit & push complete") : String(localized: "Commit complete")),
                subtitle: result.branch,
                detailLines: detailLines
            ))
        case .nothingToCommit:
            gitToastState.dismissProgress()
            gitAlert = .error(String(localized: "There are no changes to commit."))
        case .tooManyChanges:
            // Status was truncated (>500 files): the commit was blocked to avoid silently
            // dropping files 501+. Always surface a message — falling back to a hardcoded
            // string if the view model ever leaves actionErrorMessage unset — because a
            // blocked commit with no feedback would be the very silent failure this guards
            // against. (Kept separate from .failure, which intentionally stays quiet when its
            // busy/no-session guard returns with no message.) No success toast/SHA.
            gitToastState.dismissProgress()
            gitAlert = .error(gitAvailabilityViewModel.actionErrorMessage
                ?? String(localized: "Too many changes to quick-commit. Commit in smaller batches, or use git directly."))
        case .failure:
            gitToastState.dismissProgress()
            if let message = gitAvailabilityViewModel.actionErrorMessage {
                gitAlert = .error(message)
            }
        }
    }

    @MainActor
    private func performGitCheckout(_ target: GitCheckoutTarget, stashingChanges: Bool = false) async {
        let outcome = await gitAvailabilityViewModel.checkout(target, stashingChanges: stashingChanges)
        if outcome == .requiresStash {
            gitAlert = .dirtyCheckout(target)
        } else if let message = gitAvailabilityViewModel.actionErrorMessage {
            // Surface real failures and partial successes (branch switched but the
            // stashed changes could not be restored) — the view model sets
            // actionErrorMessage in both cases and clears it on every new checkout.
            gitAlert = .error(message)
        }
    }

    @MainActor
    private func performGitRemoteAction(_ action: GitRemoteAction) async {
        gitToastState.showProgress(GitActionProgress(
            title: action.progressTitle,
            subtitle: gitAvailabilityViewModel.currentBranchName
        ))

        if await gitAvailabilityViewModel.performRemoteAction(action) {
            gitToastState.showSuccess(GitActionSuccess(
                title: action.successTitle,
                subtitle: gitAvailabilityViewModel.currentBranchName,
                detailLines: [gitAvailabilityViewModel.lastActionMessage]
                    .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
            ))
        } else {
            gitToastState.dismissProgress()
            if let message = gitAvailabilityViewModel.actionErrorMessage {
                gitAlert = .error(message)
            }
        }
    }

    private func modelSwitchAlertPresentation(_ confirmation: ModelSwitchConfirmation) -> Alert {
        Alert(
            title: Text("Change Model?"),
            message: Text(confirmation.message ?? confirmation.warnings.map { "\($0.title)\n\n\($0.message)" }.joined(separator: "\n\n")),
            primaryButton: .default(Text("Change Model")) {
                Task { await viewModel.confirmModelSwitch(confirmation) }
            },
            secondaryButton: .cancel(Text("Cancel")) { viewModel.cancelModelSwitch() }
        )
    }

    private func gitAlertPresentation(_ alert: GitChatAlert) -> Alert {
        switch alert {
        case .confirmRemote(let action):
            return Alert(
                title: Text(action == .pull ? "Pull Remote Changes?" : "Push Local Commits?"),
                message: Text(action == .pull
                    ? "Pull uses fast-forward only and will not create a merge commit."
                    : "Push the current branch to its configured upstream remote?"),
                primaryButton: .default(Text(action == .pull ? "Pull" : "Push")) {
                    Task { await performGitRemoteAction(action) }
                },
                secondaryButton: .cancel()
            )
        case .dirtyCheckout(let target):
            return Alert(
                title: Text("Uncommitted Changes"),
                message: Text("This workspace has uncommitted changes. Save them temporarily, switch branches, then restore any saved changes for the destination branch."),
                primaryButton: .default(Text("Stash & Switch")) {
                    Task { await performGitCheckout(target, stashingChanges: true) }
                },
                secondaryButton: .cancel()
            )
        case .error(let message):
            return Alert(
                title: Text("Git Action Failed"),
                message: Text(message),
                dismissButton: .default(Text("OK")) {
                    gitAvailabilityViewModel.clearActionError()
                }
            )
        }
    }

    @ViewBuilder
    private var composerAccessoryStack: some View {
        if composerAccessoryVisibleItemCount > 0 {
            VStack(spacing: composerAccessoryVerticalSpacing) {
                if let find, let sessionID = transcriptMediaSessionID {
                    ChatFindBar(find: find, client: viewModel.client, sessionID: sessionID) { self.find = nil }
                        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { findBarHeight = $0 }
                }
                // With no run status to sit beside, the scroll chip tops the stack on its own.
                if showsScrollToBottomButton, activeRunStatusPresentation == nil {
                    scrollToBottomChip(isVisible: true)
                        .fixedSize(horizontal: false, vertical: true)
                        .transition(ChatMotion.bottomOverlayTransition(reduceMotion: reduceMotion))
                }

                if let notice = viewModel.currentNotice {
                    NoticeChip(text: notice.text, level: notice.level, dismiss: viewModel.dismissNotice)
                        // A two-line notice is taller than one status row.
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { noticeChipHeight = $0 }
                        // Once per notice: the same notice shown again keeps its id.
                        .onChange(of: notice.id, initial: true) {
                            AccessibilityNotification.Announcement(notice.text).post()
                        }
                        .transition(ChatMotion.bottomOverlayTransition(reduceMotion: reduceMotion))
                }

                if hasCompactStatusItems {
                    compactStatusRow
                        .transition(ChatMotion.bottomOverlayTransition(reduceMotion: reduceMotion))
                }
            }
            .padding(.horizontal)
            .adaptiveReadableContent(maxWidth: AdaptiveReadableContentWidth.chat)
            // The composer uses this height as its own size budget. Measure the chips before lifting them above it.
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { composerAccessoriesHeight = $0 }
            .padding(.bottom, visibleComposerHeight + 8)
            .zIndex(8)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: showsScrollToBottomButton)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: composerAccessoryVisibleItemCount)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: activeRunStatusPresentation)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: viewModel.currentNotice)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: visibleSessionNotices)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: showsApprovalBypassStatus)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: goalChipPresentation)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: viewModel.sessionDecisionReview)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: viewModel.pinnedBackgroundTasks)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: viewModel.queuedMessagePreviews)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: showsApprovalChip)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: ownerAdmissions)
            .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: showsWorkChips)
        }
    }

    private var ownerAdmissions: [OwnerAdmission] { viewModel.ownerAttachment?.admissions ?? [] }

    private var queuedMessagesCount: Int { viewModel.queuedMessageCount }

    private var hasCompactStatusItems: Bool {
        activeRunStatusPresentation != nil || hasReservedCompactStatusItems
    }

    private var hasReservedCompactStatusItems: Bool {
        activeRunStatusPresentation?.reservesTranscriptSpace == true || !visibleSessionNotices.isEmpty
            || showsSheetChipRow || goalChipPresentation != nil || showsApprovalBypassStatus
            || viewModel.sessionDecisionReview != nil || visiblePromptWithdrawal != nil
    }

    private var compactStatusItems: some View {
        StatusChipGroup(
            reservesFirstSegment: activeRunStatusPresentation?.reservesTranscriptSpace ?? true,
            onReservedHeightChange: { compactStatusHeight = $0 }
        ) {
            if let activeRunStatusPresentation {
                RunStatusChip(activeRunStatusPresentation, agentName: viewModel.assistantName)
                    .layoutPriority(-1)
            }
            ForEach(visibleSessionNotices, id: \.self) { notice in
                NoticeChip(text: notice.text, level: notice.level, expandsOnTap: true) { dismissedSessionNotices.insert(notice) }
            }
            if showsWorkChips, viewModel.showsBackgroundWorkEntry {
                backgroundTasksChip
            }
            if let ownerWorkNotice {
                StatusChip(label: ownerWorkNotice, icon: .symbol("info.circle"))
                    .accessibilityIdentifier("background-work-owner-notice-chip")
            }
            if let goalChipPresentation {
                StatusChip(label: goalChipPresentation.label, icon: .symbol(goalChipPresentation.symbol))
            }
            if let review = viewModel.sessionDecisionReview {
                decisionReviewChip(review)
            }
            if showsApprovalBypassStatus {
                StatusChip(
                    label: String(localized: "Approval bypass active"),
                    icon: .symbol("bolt.slash.fill"),
                    emphasis: .warning
                ) {
                    showApprovalBypassOffConfirmation = true
                }
                .disabled(viewModel.pendingActionCoordinator.isRespondingToApproval)
                .accessibilityHint(String(localized: "Turn off approval bypass"))
                .alert(String(localized: "Turn off approval bypass"), isPresented: $showApprovalBypassOffConfirmation) {
                    Button(String(localized: "Turn off approval bypass"), role: .destructive) {
                        Task { await viewModel.pendingActionCoordinator.disableApprovalBypassForCurrentSession() }
                    }
                    Button(String(localized: "Cancel"), role: .cancel) {}
                }
                .transition(ChatMotion.bottomOverlayTransition(reduceMotion: reduceMotion))
            }
            if let withdrawal = visiblePromptWithdrawal {
                Text(promptWithdrawalText(withdrawal))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if showsApprovalChip {
                approvalChip
            }
            if showsQueuedMessagesChip {
                queuedMessagesChip
            }
        }
    }

    private var visiblePromptWithdrawal: PromptWithdrawal? {
        guard !viewModel.isSubmittingMessage, viewModel.pendingActionCoordinator.approvalPrompt == nil,
              viewModel.pendingActionCoordinator.clarificationPrompt == nil, viewModel.pendingActionCoordinator.vaultPrompt == nil else { return nil }
        return viewModel.pendingActionCoordinator.withdrawal
    }

    private func promptWithdrawalText(_ withdrawal: PromptWithdrawal) -> String {
        switch (withdrawal.kind, withdrawal.reason) {
        case (.approval, .timeout): String(localized: "Approval timed out, so the action did not run.")
        case (.approval, .stopped): String(localized: "The approval request was withdrawn when the Agent stopped.")
        case (.approval, .shutdown): String(localized: "The approval request was withdrawn when the Agent shut down.")
        case (.clarify, .timeout): String(localized: "The question timed out.")
        case (.clarify, .stopped): String(localized: "The question was withdrawn when the Agent stopped.")
        case (.clarify, .shutdown): String(localized: "The question was withdrawn when the Agent shut down.")
        }
    }

    /// TAL-2021: the approval the composer's question slot shows, unless it is collapsed into its chip.
    private var approvalContent: ApprovalRequestContent? {
        guard isApprovalExpanded, let approvalPrompt = viewModel.pendingActionCoordinator.approvalPrompt else { return nil }
        return ApprovalRequestContent(
            prompt: approvalPrompt,
            isResponding: viewModel.pendingActionCoordinator.isRespondingToApproval,
            errorMessage: viewModel.pendingActionCoordinator.approvalErrorMessage,
            onChoice: { choice in
                Task {
                    let didRespond = await viewModel.pendingActionCoordinator.respondToApproval(choice)
                    if didRespond {
                        ChatHaptics.approvalSubmitted(choice, isEnabled: isHapticsEnabled)
                    }
                }
            },
            onSkipAll: {
                Task {
                    let didSkip = await viewModel.pendingActionCoordinator.skipApprovalsForCurrentSession()
                    if didSkip {
                        ChatHaptics.approvalBypassEnabled(isEnabled: isHapticsEnabled)
                    }
                }
            },
            onCollapse: { collapsedApprovalID = approvalPrompt.id }
        )
    }

    private var isApprovalExpanded: Bool {
        viewModel.pendingActionCoordinator.approvalPrompt.map { $0.id != collapsedApprovalID } == true
    }

    /// A question takes the slot first, so the chip stands only for an approval the user folded away.
    private var showsApprovalChip: Bool {
        viewModel.pendingActionCoordinator.approvalPrompt != nil && !isApprovalExpanded && viewModel.pendingActionCoordinator.clarificationPrompt == nil
    }

    private var approvalChip: some View {
        StatusChip(
            label: String(localized: "Approval needed"),
            icon: .symbol("exclamationmark.triangle"),
            emphasis: .attention
        ) {
            collapsedApprovalID = nil
        }
        .accessibilityHint(String(localized: "Shows the approval"))
    }

    /// What waits on the user or to send after this response (TAL-630, TAL-2021); tapping opens it.
    private var showsSheetChipRow: Bool {
        (showsWorkChips && viewModel.showsBackgroundWorkEntry) || ownerWorkNotice != nil || showsQueuedMessagesChip
            || showsApprovalChip
    }

    /// TAL-1337: an owner chat whose owner cannot show or report its work has no rows to open, so the reason stands on
    /// its own, beside the Duo's bar too.
    private var ownerWorkNotice: String? {
        viewModel.pinnedBackgroundTaskCount == 0 ? BackgroundWorkSheet.ownerNotice(viewModel.backgroundOwnerWork) : nil
    }

    /// The Duo's vertical bar already shows background tasks and queued messages as badged items, so their chips step
    /// aside there (TAL-1542). The keyboard shrinks that bar until those items fold into its overflow menu, so the chips
    /// return while the composer is focused.
    private var showsWorkChips: Bool { !hasVerticalToolbar || composerIsFocused }

    /// A badge cannot say "Outcome unknown", so that warning keeps its chip beside the vertical bar too.
    private var showsQueuedMessagesChip: Bool {
        queuedMessagesCount > 0 && (showsWorkChips || hasUnknownOwnerAdmission)
    }

    private var hasUnknownOwnerAdmission: Bool { ownerAdmissions.contains(where: \.isOutcomeUnknown) }

    private func backgroundTasksAction() {
        showsBackgroundWorkSheet = true
    }

    private func queuedMessagesAction() {
        showsQueuedMessagesSheet = true
    }

    /// TAL-1965: the session's open decision review; tapping Open pushes it.
    private func decisionReviewChip(_ review: DecisionReviewRef) -> some View {
        StatusChip(
            label: String(localized: "Decision review: \(review.progress.answered) of \(review.progress.total) answered"),
            icon: .symbol("checklist"),
            action: String(localized: "Open")
        ) {
            openedDecisionReviewID = review.reviewId
        }
        .accessibilityHint(String(localized: "Opens the decision review"))
        .accessibilityIdentifier("decision-review-chip")
    }

    /// The pinned count, or with nothing pinned, the server's delegation summary that keeps Background Work open (TAL-1580).
    private var backgroundTasksChip: some View {
        let count = viewModel.pinnedBackgroundTaskCount
        let label = count == 0 ? viewModel.backgroundDelegationSummary.map { BackgroundWorkSheet.deliverySummary($0).joined(separator: " · ") } : nil
        return StatusChip(
            label: label ?? String(localized: "Background tasks · \(count)"),
            icon: .symbol("square.stack.3d.up"),
            onTap: backgroundTasksAction
        )
        .accessibilityHint(String(localized: "Shows the background tasks"))
    }

    /// An owner input with an unknown outcome blocks sending until it is retried or discarded, so it says so (TAL-1043).
    private var queuedMessagesChip: some View {
        let unknown = hasUnknownOwnerAdmission
        return StatusChip(
            label: unknown ? String(localized: "Outcome unknown") : String(localized: "\(queuedMessagesCount) queued"),
            icon: .symbol(unknown ? "questionmark.circle" : "text.badge.plus"),
            emphasis: unknown ? .prominent : .standard,
            onTap: queuedMessagesAction
        )
        .accessibilityHint(String(localized: "Shows the queued messages"))
    }

    /// Compact statuses share one surface; the separate scroll chip keeps its configured side.
    /// A hidden twin keeps the status group centred.
    private var compactStatusRow: some View {
        let scrollChipLeads = ChatScrollToBottomButtonSide
            .storedValue(scrollToBottomButtonSideRawValue)
            .leads(in: layoutDirection)
        return HStack(spacing: composerAccessoryVerticalSpacing) {
            if showsScrollToBottomButton, activeRunStatusPresentation != nil {
                scrollToBottomChip(isVisible: scrollChipLeads)
            }
            compactStatusItems
            if showsScrollToBottomButton, activeRunStatusPresentation != nil {
                scrollToBottomChip(isVisible: !scrollChipLeads)
            }
        }
        // Let the fallback stack set the height without stretching the separate scroll chip.
        .fixedSize(horizontal: false, vertical: true)
    }

    /// The scroll-to-latest chip; an invisible one only holds its place.
    private func scrollToBottomChip(isVisible: Bool) -> some View {
        StatusChipButton(
            systemImage: "arrow.down",
            accessibilityLabel: String(localized: "Scroll to latest message")
        ) {
            scrollToBottomRequest += 1
        }
        .fixedSize()
        .opacity(isVisible ? 1 : 0)
        .disabled(!isVisible)
        .accessibilityHidden(!isVisible)
    }

    /// Observes reveal updates here while reusing ChatTranscriptView's renderer and the chat's state-backed actions.
    private struct ChatMessageListView: View {
        let chat: ChatView
        let viewModel: ChatViewModel
        /// An input of its own: the chat's state behind it changes without `chat` comparing unequal, so a page that comes
        /// beside after the transcript drew would otherwise leave tool cards opening inline (TAL-1979).
        let companionPageIsBeside: Bool
        /// A tool row's whole-result fetch is the screen's read (TAL-2338): leaving the chat cancels it, recycling a row does not.
        @State private var reads = ScreenReads()
        /// TAL-1478: a tool card's details opening on the companion page, one instance for every pass.
        @State private var showBeside = ChatEnvironmentAction<ToolCall, Void> { _ in }
#if DEBUG
        @Environment(\.chatBodyEvaluation) private var recordBodyEvaluation
#endif

        var body: some View {
#if DEBUG
            let _ = recordBodyEvaluation?("messages")
#endif
            ChatTranscriptView(
                isLoading: viewModel.isLoading || chat.awaitsInitialTranscript,
                errorMessage: viewModel.errorMessage,
                messages: viewModel.messages,
                excerptRevision: viewModel.excerptRevision,
                displayedTranscriptMessages: chat.displayedTranscriptMessages,
                branchedFrom: viewModel.branchedFrom,
                reasoningGroupsForAnchor: { anchorMessageID in
                    viewModel.reasoningGroupsForAnchor(anchorMessageID)
                },
                completedToolCallGroupsForAnchor: { anchorMessageID in
                    viewModel.completedToolCallGroupsForAnchor(anchorMessageID)
                },
                archivedActivityRowsForAnchor: { anchorMessageID in
                    viewModel.archivedActivityRowsForAnchor(anchorMessageID)
                },
                earlierSceneRowsForTurn: { transcriptMessage in
                    viewModel.earlierSceneRows(for: transcriptMessage)
                },
                earlierSceneRowsLoadStateForTurn: { transcriptMessage in
                    viewModel.earlierSceneRowsLoadState(for: transcriptMessage)
                },
                onLoadEarlierSceneRows: { transcriptMessage in
                    Task { await viewModel.loadEarlierSceneRows(for: transcriptMessage) }
                },
                liveReasoningText: viewModel.liveReasoningText,
                liveActivityRows: viewModel.liveActivityRows,
                reasoningAnchorMessageID: viewModel.reasoningAnchorMessageID,
                liveToolCalls: viewModel.liveToolCalls,
                toolCallAnchorMessageID: viewModel.toolCallAnchorMessageID,
                streamingAssistantMessageID: viewModel.streamingAssistantMessageID,
                liveTokensPerSecond: viewModel.liveTokensPerSecond,
                showsRunStateCheck: viewModel.showsRunStateCheck,
                clarificationPrompt: viewModel.pendingActionCoordinator.clarificationPrompt,
                showsThinkingAndToolCards: chat.showsThinkingAndToolCards,
                shouldFollowLatestMessage: chat.shouldFollowLatestMessage,
                isDisclosureSettling: chat.isDisclosureSettling,
                latestTranscriptMessageRole: chat.latestTranscriptMessageRole,
                isScrolledNearBottom: chat.isScrolledNearBottom,
                activeStreamID: viewModel.activeStreamID,
                streamingScrollTrigger: { viewModel.streamingScrollTrigger },
                cacheFirstReconcileScrollToken: viewModel.cacheFirstReconcileScrollToken,
                transcriptMessageSpacing: chat.transcriptMessageSpacing,
                transcriptBlockSpacing: chat.transcriptBlockSpacing,
                transcriptBottomInsetHeight: chat.transcriptBottomInsetHeight,
                confinesToDivisionPane: chat.hasVerticalDivision || chat.tabletopIsActive,
                scrollToBottomRequest: chat.scrollToBottomRequest,
                followReplayRequest: chat.followReplayRequest,
                assistantName: viewModel.assistantName,
                localAttachmentPreviews: viewModel.attachmentCoordinator.localAttachmentPreviews,
                listeningMessageID: viewModel.listeningMessageID,
                isViewingCachedData: viewModel.isViewingCachedData,
                isSessionReadOnly: viewModel.isSessionReadOnly,
                canBranch: viewModel.canBranch,
                hasOlderMessages: viewModel.hasOlderMessages,
                isLoadingOlderMessages: viewModel.isLoadingOlderMessages,
                isRegeneratingMessage: viewModel.isRegeneratingMessage,
                isEditingMessage: viewModel.isEditingMessage,
                isForkingMessage: viewModel.isForkingMessage,
                loadAttachmentImage: { path in
                    await viewModel.attachmentCoordinator.attachmentImageData(path: path)
                },
                loadAttachmentData: { path in
                    await viewModel.attachmentRawData(path: path)
                },
                loadTranscriptMediaImage: { reference in
                    await viewModel.attachmentCoordinator.transcriptMediaThumbnailData(for: reference)
                },
                loadTranscriptMediaData: { reference in
                    await viewModel.attachmentCoordinator.transcriptMediaData(for: reference)
                },
                transcriptMediaCacheNamespace: chat.transcriptMediaCacheNamespace,
                actionContext: { message, visibleIndex in
                    viewModel.actionContext(for: message, visibleIndex: visibleIndex)
                },
                shouldRenderMessageRow: chat.shouldRenderMessageRow,
                onLoadMessages: {
                    await chat.loadMessages(isUserRefresh: true, joinsLoadInFlight: true)
                },
                onLoadOlderMessages: { beforePrepend in
                    await chat.loadOlderMessages(beforePrepend: beforePrepend)
                },
                onUpdateScrollMetrics: chat.updateScrollMetrics,
                onFollowEvent: chat.handleFollowEvent,
                onDisclosureToggle: chat.suspendBottomAnchorForDisclosure,
                onFollowSuppressed: chat.recordSuppressedFollow,
                onDismissKeyboard: chat.dismissKeyboard,
                onScrollToBottom: chat.scrollToBottom,
                onScrollToLatestTranscriptMessage: { proxy in
                    chat.scrollToLatestTranscriptMessage(proxy)
                },
                onScrollToLatestContent: { proxy, animated in
                    chat.scrollToLatestContent(proxy, animated: animated)
                },
                onPreviewAttachment: { attachment, localData in
                    chat.presentPreviewRestoringComposerFocusIfNeeded {
                        chat.attachmentPreviewItem = ChatAttachmentPreviewItem(message: attachment, localData: localData)
                    }
                },
                onPreviewTranscriptMedia: { reference in
                    chat.transcriptMediaPreviewItem = TranscriptMediaPreviewItem(reference: reference)
                },
                onToggleListening: { context in
                    viewModel.toggleListening(to: context)
                },
                onSelectText: { context in
                    chat.selectableResponseText = SelectableTextPresentation(context: context)
                },
                onRegenerate: chat.beginRegenerateResponse,
                onEdit: chat.beginEditMessage,
                onFork: { context in
                    Task { await chat.forkFromMessage(context) }
                },
                onCopy: { context in
                    PlatformHooks.copyText(context.copyText)
                },
                inlineCommitContext: chat.inlineCommitContext,
                onInlineCommit: {
                    Task { await chat.performQuickCommit(push: true) }
                },
                turnChangesSummary: chat.turnChangesRecapSummary,
                onOpenTurnDiff: {
                    chat.presentTurnDiff(for: chat.turnChangesRecapSummary)
                },
                onOpenTurnFileDiff: { file in
                    chat.presentTurnDiff(.file(file))
                },
                retainedRowCache: chat.retained?.rows,
                retainedChat: chat.retained,
                restoredReadingRowID: chat.restoredReadingRowID,
                onReaderMoved: chat.recordReadingRow,
                unreadFromMessageID: viewModel.unreadFromMessageID,
                onPlaceUnreadRule: chat.placeReaderAtUnreadRule,
                isResolvingSearchLanding: chat.isResolvingSearchLanding,
                searchLandingRowID: chat.searchLandingRowID,
                find: chat.find,
                findRow: { key in
                    chat.displayedTranscriptMessages.first { $0.shows(rowKey: key) }?.renderID
                }
            )
            .environment(\.chatShowsReasoning, viewModel.showsReasoning)
            .toolResultActions(of: chat)
            .environment(\.chatCompanionPresentation, companionPresentation)
            .environment(\.chatScreenReads, reads)
            .ownsReads(reads)
            .environment(\.chatReactionModel, viewModel)
            .chatEnvironmentAction(\.chatReact) { intent in
                Task {
                    if let error = await viewModel.react(intent, modelContext: chat.modelContext) {
                        viewModel.showNotice(error.localizedDescription, level: .error)
                        chat.onAPIError(error)
                    }
                }
            }
            .chatEnvironmentAction(\.voiceNoteAction) { id, action in
                switch action {
                case .retry:
                    Task {
                        if chat.needsSessionStart {
                            guard await chat.startPendingSession() else { return }
                        }
                        await viewModel.retryVoiceNote(messageID: id, modelContext: chat.modelContext)
                    }
                case .remove:
                    viewModel.removeVoiceNote(messageID: id)
                }
            }
            .environment(\.pendingSteerControls, PendingSteerControls(
                actions: viewModel.pendingSteerActions,
                inFlight: viewModel.steerActionsInFlight
            ))
            .chatEnvironmentAction(\.pendingSteerAction) { id, action in
                Task {
                    switch action {
                    case .sendNow: await viewModel.sendPendingSteerNow(id: id)
                    case .edit: await viewModel.withdrawPendingSteer(id: id, reason: .edit)
                    case .cancel: await viewModel.withdrawPendingSteer(id: id, reason: .cancel)
                    }
                }
            }
            // TAL-426: a steer taken back (Edit, or a Stop of this device's steer) returns after the draft, blank line between.
            .onChange(of: viewModel.returnedComposerTexts) { _, texts in
                guard !texts.isEmpty else { return }
                let returned = viewModel.takeReturnedComposerTexts().joined(separator: "\n\n")
                chat.appendReturnedComposerText(returned)
                chat.composerIsFocused = true
            }
        }

        /// TAL-1478: tool cards open their details on the companion page while it shows beside the chat.
        private var companionPresentation: ChatCompanionPresentation? {
            guard companionPageIsBeside else { return nil }
            let viewModel = viewModel
            showBeside.handler = { viewModel.showOnCompanionPage(.toolResult($0)) }
            return ChatCompanionPresentation(shownToolCallID: viewModel.companionFocus.shownToolCallID, action: showBeside)
        }
    }

    /// What a tool card's result opens and loads, wherever the card shows: in the transcript and on the companion page
    /// (TAL-1478). The caller supplies the screen reads its fetches run under.
    fileprivate struct ToolResultActions: ViewModifier {
        let chat: ChatView
        @State private var openScreen = ChatEnvironmentAction<Void, Void> { _ in }
        @State private var openTerminal = ChatOpenTerminal { _ in }

        func body(content: Content) -> some View {
            let viewModel = chat.viewModel
            openScreen.handler = { _ in chat.openAgentScreen() }
            openTerminal.handler = { reference in
                guard chat.offersTerminal else { return }
                chat.openedTerminal = viewModel.terminalFollowModel(reference)
            }
            return content
                .environment(\.chatOpenScreen, chat.offersAgentScreen ? openScreen : nil)
                .transcriptLinks(perform: chat.handleTranscriptLink)
                .environment(\.chatTranscriptMedia, ChatTranscriptMedia(
                    cacheNamespace: chat.transcriptMediaCacheNamespace,
                    loadImage: { reference in await viewModel.attachmentCoordinator.transcriptMediaThumbnailData(for: reference) },
                    loadData: { reference in await viewModel.attachmentCoordinator.transcriptMediaData(for: reference) },
                    preview: { reference in chat.transcriptMediaPreviewItem = TranscriptMediaPreviewItem(reference: reference) },
                    htmlPreviewURL: { viewModel.client.transcriptHTMLPreviewURL(for: $0) }
                ))
                .chatEnvironmentAction(\.chatFullToolResultLoader) { toolCallID in
                    { try await viewModel.fullToolResult(toolCallID: toolCallID) }
                }
                .environment(\.chatProcessOutputTails, viewModel.processOutputTails)
                .chatEnvironmentAction(\.chatDecisionReviewLoader) { reviewID in
                    { try await viewModel.decisionReview(id: reviewID) }
                }
                .chatEnvironmentAction(\.chatOpenDecisionReview) { reviewID in
                    chat.openedDecisionReviewID = reviewID
                }
                .chatEnvironmentAction(\.chatOpenBackgroundTask) { taskID in
                    chat.focusedBackgroundTaskID = taskID
                    chat.showsBackgroundWorkSheet = true
                }
                .environment(\.chatOpenTerminal, chat.offersTerminal ? openTerminal : nil)
                .chatEnvironmentAction(\.chatProposalModel) { proposalID in
                    ProposalCardModel(proposalID: proposalID, client: viewModel.client)
                }
                .chatEnvironmentAction(\.chatShowBlockModel) { blockID in
                    ShowBlockCardModel(blockID: blockID, client: viewModel.client)
                }
                .chatEnvironmentAction(\.chatOpenCodeBlockPreview) { preview in
                    chat.presentPreviewRestoringComposerFocusIfNeeded {
                        chat.openedCodeBlockPreview = preview
                    }
                }
                .chatEnvironmentAction(\.chatOpenWorkspaceFile) { link in
                    chat.openWorkspaceFile(link)
                }
        }
    }

    /// TAL-1968: a workspace file a transcript block opens: on the companion page when it is beside the chat, else in
    /// the file preview a file link opens. TAL-2323: a read or search result's line opens in that preview, like a
    /// transcript link to a line.
    private func openWorkspaceFile(_ link: WorkspaceFileLink) {
        if companionPageIsBeside, link.line == nil {
            viewModel.pinCompanionFile(link.path)
        } else {
            openedFileLink = link
        }
    }

    private func handleTranscriptLink(_ url: URL) -> OpenURLAction.Result {
        webLinkOpenTask?.cancel()
        // The live workspace: `/workspace` and the composer can change it after the session loads.
        switch TranscriptLinkRoute.route(url, workspaceRoot: viewModel.selectedWorkspacePath) {
        case .workspaceFile(let link):
            openedFileLink = link
        case .inAppBrowser(let url):
            webLinkOpenTask = Task {
                guard !Task.isCancelled,
                      let page = await InAppSafariPage.fallback(for: url),
                      !Task.isCancelled else { return }
                openedWebPage = page
            }
        case .app(let url):
            AppIntentRouter.shared.requestDeepLink(url)
        case .system:
            return .systemAction
        }
        return .handled
    }

    private func openPendingReportLink() {
        guard let url = pendingReportLink else { return }
        pendingReportLink = nil
        OpenURLAction(handler: handleTranscriptLink)(url)
    }

    private func fileLinkSheet(for link: WorkspaceFileLink) -> some View {
        NavigationStack {
            FilePreviewView(
                session: session,
                server: server,
                entry: WorkspaceEntry(name: link.name, path: link.path),
                initialLine: link.line,
                onAPIError: onAPIError
            )
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { openedFileLink = nil }
                }
            }
        }
    }

    /// The chat-canvas layout direction. Driven by the manual Settings → Chat
    /// RTL toggle (#259); applied only to the transcript + composer so the
    /// sidebar, settings, and navigation chrome stay in the default direction.
    private var chatLayoutDirection: LayoutDirection {
        ChatTranscriptDisplaySettings.chatLayoutDirection(rtlEnabled: rtlChatLayoutEnabled)
    }

    private var shouldFollowLatestMessage: Bool {
        find == nil && followLatch.isFollowing
    }

    /// Automatic follows run only while the latch is on and no disclosure
    /// toggle is mid-animation.
    private var isFollowingLatestContent: Bool {
        shouldFollowLatestMessage && !isDisclosureSettling
    }

    private var isDisclosureSettling: Bool {
        disclosureSettle.isSettling
    }

    private var showsScrollToBottomButton: Bool {
        find == nil && !isScrolledNearBottom && (viewModel.activeStreamID == nil || !shouldFollowLatestMessage)
    }

    /// Leaves the draft to the composer: reading it here would re-run the whole chat on every keystroke (TAL-852).
    private var isComposerChromeCompactWithoutDraft: Bool {
        ChatScrollPolicy.shouldUseCompactComposer(
            isReadingOlderTranscript: isReadingOlderTranscript,
            hasMessages: viewModel.hasMessages,
            isFocused: composerIsFocused,
            hasDraft: false,
            hasPendingAttachments: !viewModel.attachmentCoordinator.composerAttachments.isEmpty,
            isLoadingComposerConfiguration: viewModel.isLoadingComposerConfiguration,
            isBusyOrUnavailable: isComposerBusyOrUnavailable,
            requiresExpandedPresentation: composerRequiresExpandedPresentation || viewModel.pendingActionCoordinator.clarificationPrompt != nil || viewModel.pendingActionCoordinator.connectionOperation != nil
        )
    }

    private var transcriptBottomInsetHeight: CGFloat {
        if tabletopIsActive { return 8 }
        let inset = max(96, visibleComposerHeight + 44 + composerAccessorySpacerHeight())
        guard composerAvailableHeight > 0 else { return inset }
        // A short pane, as on an iPhone in landscape with the keyboard up, keeps the transcript's minimum in view
        // above the composer instead of scrolling it all out of the viewport (TAL-680).
        return min(inset, max(visibleComposerHeight, composerAvailableHeight - ComposerCardSizing.minimumTranscriptHeight))
    }

    private var isComposerBusyOrUnavailable: Bool {
        viewModel.isViewingCachedData
            || viewModel.isSubmittingMessage
            || viewModel.isCompressingSession
            || viewModel.attachmentCoordinator.isUploadingAttachment
            || viewModel.isUpdatingComposerConfiguration
            || viewModel.isCancellingStream
            || viewModel.sendErrorMessage != nil
            || viewModel.streamWarningMessage != nil
            || viewModel.composerConfigurationErrorMessage != nil
            || viewModel.attachmentCoordinator.uploadAttachmentErrorMessage != nil
    }

    private var activeRunStatusPresentation: ChatActiveRunStatusPresentation? {
        ChatActiveRunStatusPolicy.presentation(
            // The Files button shows its own start.
            isStartingChat: viewModel.isSubmittingMessage || (sessionStart == .starting && !isOpeningFiles),
            hasActiveStream: viewModel.activeStreamID != nil,
            activeStreamRecoveryState: viewModel.activeStreamRecoveryState,
            isCancellingStream: viewModel.isCancellingStream,
            isSyncingTranscript: showsSyncingPill,
            isBackgroundTurn: viewModel.isBackgroundTurnActive,
            activeRunStartedAt: viewModel.activeRunStartedAt,
            isCompressing: viewModel.isCompressingSession,
            compressionStartedAt: viewModel.compressionStartedAt,
            serverRunStatus: viewModel.runStatus,
            hasServerRunStatus: viewModel.hasServerRunStatus
        )
    }

    private var visibleSessionNotices: [SessionNotice] {
        viewModel.sessionNotices.filter { !dismissedSessionNotices.contains($0) }
    }

    private var showsApprovalBypassStatus: Bool {
        viewModel.isSessionApprovalBypassEnabled && viewModel.pendingActionCoordinator.approvalPrompt == nil
    }

    private var goalChipPresentation: SessionGoalChipPresentation? {
        SessionGoalChipPresentation(goal: viewModel.sessionGoal)
    }

    /// Reserve measured compact entries and the transient notice, excluding syncing and the scroll chip.
    private func composerAccessorySpacerHeight() -> CGFloat {
        var height: CGFloat = viewModel.currentNotice == nil ? 0 : noticeChipHeight
        var itemCount = viewModel.currentNotice == nil ? 0 : 1
        if hasReservedCompactStatusItems {
            height += compactStatusHeight
            itemCount += 1
        }
        if find != nil {
            height += findBarHeight
            itemCount += 1
        }

        if itemCount > 1 {
            height += CGFloat(itemCount - 1) * composerAccessoryVerticalSpacing
        }
        return height
    }

    private var composerAccessoryVisibleItemCount: Int {
        var count = find == nil ? 0 : 1
        if viewModel.currentNotice != nil {
            count += 1
        }
        if !visibleSessionNotices.isEmpty {
            count += 1
        }
        if activeRunStatusPresentation != nil || showsScrollToBottomButton {
            count += 1
        }
        if goalChipPresentation != nil {
            count += 1
        }
        if viewModel.sessionDecisionReview != nil || visiblePromptWithdrawal != nil {
            count += 1
        }
        if showsApprovalBypassStatus {
            count += 1
        }
        if showsSheetChipRow {
            count += 1
        }
        return count
    }

    private var displayTitle: String {
        viewModel.pendingResourceChange?.title ?? viewModel.displayTitle
    }

    private var headerSubtitle: String? {
        if let pending = viewModel.pendingResourceChange { return pending.status }
        return ChatToolbarSubtitleResolver.subtitle(
            placeLabel: viewModel.headerPlaceLabel,
            executionMode: viewModel.executionMode
        )
    }

    private func shouldRenderMessageRow(_ message: ChatMessage) -> Bool {
        if message.content?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
            return true
        }

        return message.role == "user" && message.attachments?.isEmpty == false
    }

    private var transcriptMessages: [TranscriptMessage] {
        viewModel.displayedTranscriptMessages
    }

    private var displayedTranscriptMessages: [TranscriptMessage] {
        transcriptMessages
    }

    private var latestTranscriptMessageID: String? {
        transcriptMessages.last.map { ChatTranscriptView.containerID(for: $0.id) }
    }

    private var latestTranscriptMessageRole: String? {
        transcriptMessages.last?.message.role
    }

    private func prepareInitialAppearance() {
        viewModel.setShowsLiveActivityResponseExcerpts(showsLiveActivityResponseExcerpts)
        if loadsInitialMessages {
            viewModel.prepareInitialMessageLoad(modelContext: modelContext)
            // The transcript request goes out while the chat appears; its response applies once it has (TAL-839).
            viewModel.prefetchInitialMessages()
        }
    }

    /// A taken-over chat whose first load finished: everything it shows is loaded and running already.
    private var resumesLoadedChat: Bool {
        takesOverLiveChat && retained?.hasLoaded == true
    }

    private func handleInitialAppearanceTask() async {
        await hydrateDraftIfNeeded()
        guard !resumesLoadedChat else {
            await resolveSearchLanding()
            guard !Task.isCancelled else { return }
            traceTranscriptReady(.retained)
            // The chat is loaded and its work runs already; nothing is fetched again (TAL-1477).
            acknowledgeViewedCompletions()
            isInitialComposerFocusContentReady = true
            applyInitialComposerFocusPolicyIfNeeded()
            return
        }
        // Rows before the cache paint are the kept chat's; rows only after it are the device cache's.
        let hadRows = !viewModel.messages.isEmpty
        prepareInitialAppearance()
        if !viewModel.messages.isEmpty {
            DisplayPhaseTrace.chatVisible(sessionID: session.sessionId, in: sessionOpenTrace,
                                          hadRows ? .retained : .cache, rows: viewModel.messages.count)
        }

        // State-heavy startup work waits until the navigation transition completes; cache
        // preparation above stays synchronous so the transcript joins the first layout.
        // The appearance flip cancels this task and starts a fresh one; a cancelled task that
        // went on would replace that task's Git probe with one whose load fails as cancelled.
        guard !Task.isCancelled, didCompleteInitialAppearance else { return }

        await beginSessionWork()
    }

    private func beginSessionWork() async {
        async let chatStartup: Void = performInitialAsyncWork()
        async let gitAvailability: Void = loadInitialGitAvailability()
        async let draftAttachments: Void = restoreDraftAttachmentsIfNeeded()
        _ = await (chatStartup, gitAvailability, draftAttachments)
        if !Task.isCancelled { retained?.hasLoaded = true }
    }

    /// Creates a new chat's session and takes it on in place, so the composer the user is already
    /// typing in stays put (TAL-636). Returns whether the chat now has its session.
    private func startPendingSession() async -> Bool {
        if let task = sessionStartTask { return await task.value }
        if viewModel.hasSession, sessionStart == nil { return true }
        guard let startSession else { return false }
        sessionStart = .starting
        let generation = sessionStartGeneration
        let task = Task { @MainActor in
            let result = viewModel.hasSession ? ChatSessionStartResult.started(session) : await startSession()
            guard !Task.isCancelled, generation == sessionStartGeneration else { return false }
            switch result {
            case .started(let created, let detail):
                if !viewModel.hasSession {
                    pendingCreationSettings = viewModel.newSessionSettings
                    pendingCreationInteractionGeneration = viewModel.composerConfigurationInteractionGeneration
                    let newChatKey = ChatDraftKey.newChat(server: server, window: newChatDraftWindow)
                    persistComposerDraft()
                    let moved = draftStore.moveDraft(from: newChatKey, to: .session(server: server, session: created))
                    if pendingFirstDraft == nil, moved.text != draftMessage { draftMessage = moved.text }
                    viewModel.adoptCreatedSession(created, detail: detail)
                    session = created
                }
                // The first send joins this task, including restored configuration and file imports.
                if !draftAttachmentsPendingRetry.isEmpty {
                    draftAttachmentsAwaitingRestore = draftAttachmentsPendingRetry
                    isRestoringDraftAttachments = true
                }
                await beginSessionWork()
                await viewModel.attachmentCoordinator.uploadStagedAttachments()
                guard !Task.isCancelled, generation == sessionStartGeneration else { return false }
                if let settings = pendingCreationSettings {
                    await viewModel.restoreDraftSettings(settings,
                        expectedInteractionGeneration: pendingCreationInteractionGeneration ?? viewModel.composerConfigurationInteractionGeneration)
                    guard !Task.isCancelled, generation == sessionStartGeneration else { return false }
                    if viewModel.composerConfigurationErrorMessage != nil {
                        // The composer's status line shows the configuration error.
                        failSessionStart()
                        return false
                    }
                    pendingCreationSettings = nil
                    pendingCreationInteractionGeneration = nil
                }
                let importFailure = initialAttachments.isEmpty && (viewModel.attachmentCoordinator.sessionStartupAttachments + viewModel.attachmentCoordinator.composerAttachments).allSatisfy(\.isReadyToSend) ? nil
                    : String(localized: "Couldn't upload every attachment. Retry before sending.")
                if viewModel.attachmentCoordinator.uploadAttachmentErrorMessage != nil {
                    // The composer's status line shows the upload error.
                    failSessionStart()
                    return false
                }
                if let error = importFailure ?? (!draftAttachmentsPendingRetry.isEmpty
                    ? draftRestoreFailureMessage(retryCount: draftAttachmentsPendingRetry.count, droppedCount: 0) : nil) {
                    failSessionStart(error)
                    return false
                }
                sessionStart = nil
                return true
            case .failed(let message, let canRetry, _):
                failSessionStart(message, canRetry: canRetry)
                return false
            }
        }
        sessionStartTask = task
        let started = await task.value
        if generation == sessionStartGeneration { sessionStartTask = nil }
        return started
    }

    /// A failed start shows its message, when the composer's status line doesn't already, as an error notice above
    /// the composer (TAL-1543). Send, or a voice note's Retry, starts it again while it can be retried.
    private func failSessionStart(_ message: String? = nil, canRetry: Bool = true) {
        sessionStart = .failed(canRetry: canRetry)
        if let message { viewModel.showNotice(message, level: .error) }
    }

    private var needsSessionStart: Bool {
        startSession != nil && (!viewModel.hasSession || sessionStart != nil || sessionStartTask != nil)
    }

    private func performInitialAsyncWork() async {
        guard !Task.isCancelled else { return }
        let draftSettingsInteractionGeneration = viewModel.composerConfigurationInteractionGeneration

        if loadsInitialMessages {
            await loadMessages(appliesInitialFocus: false, isInitialLoad: true)
            guard !Task.isCancelled else { return }
        }
        acknowledgeViewedCompletions()
        if initialAttachments.isEmpty {
            isInitialComposerFocusContentReady = true
            applyInitialComposerFocusPolicyIfNeeded()
        }
        await viewModel.loadComposerStartup {
            await applyRestoredDraftSettingsIfNeeded(
                expectedInteractionGeneration: draftSettingsInteractionGeneration
            )
        }
        guard !Task.isCancelled else { return }

        await uploadInitialAttachmentsIfNeeded()
        guard !Task.isCancelled else { return }

        isInitialComposerFocusContentReady = true
        applyInitialComposerFocusPolicyIfNeeded()
        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }
    }

    private func loadInitialGitAvailability() async {
        let availabilityViewModel = GitWorkspaceAvailabilityViewModel(session: session, server: server)
        gitAvailabilityViewModel = availabilityViewModel
        retained?.gitAvailability = availabilityViewModel
        await availabilityViewModel.loadIfNeeded()
    }

    private var goalControlMenu: some View {
        GoalControlsMenu(
            currentGoal: viewModel.currentGoal,
            isViewingCachedData: viewModel.isViewingCachedData,
            isActionDisabled: isGoalActionDisabled,
            onSetGoal: {
                showsGoalSheet = true
            },
            onSubmitCommand: { command in
                Task { await submitGoalCommand(command) }
            }
        )
    }

    private var isGoalActionDisabled: Bool {
        viewModel.isViewingCachedData || viewModel.activeStreamID != nil || viewModel.isSubmittingGoal
    }

    private func loadMessages(
        appliesInitialFocus: Bool = true,
        isUserRefresh: Bool = false,
        joinsLoadInFlight: Bool = false,
        isInitialLoad: Bool = false,
        isRoutineReconciliation: Bool = false
    ) async {
        // A new chat has nothing to load until its session exists (TAL-636).
        guard viewModel.hasSession else { return }
        if isInitialLoad {
            await viewModel.loadInitialMessages(modelContext: modelContext)
            await resolveSearchLanding()
        } else if joinsLoadInFlight {
            await viewModel.refreshSession(modelContext: modelContext, isUserRefresh: isUserRefresh)
        } else {
            await viewModel.loadMessages(modelContext: modelContext, isUserRefresh: isUserRefresh,
                                         isRoutineReconciliation: isRoutineReconciliation)
        }
        // The chat closed meanwhile; its cleanup already suspended the stream and polling.
        guard !Task.isCancelled else { return }
        traceTranscriptReady(viewModel.lastError == nil ? .server : .failed)
        await viewModel.reconnectStreamIfNeeded(modelContext: modelContext)
        await viewModel.refreshBackgroundTasks()
        if appliesInitialFocus {
            applyInitialComposerFocusPolicyIfNeeded()
        }

        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }
    }

    private func resolveSearchLanding() async {
        guard !Task.isCancelled, let retained, let target = retained.searchLandingTarget else { return }
        let renderID = await viewModel.searchLandingRenderID(at: target.index, modelContext: modelContext)
        guard !Task.isCancelled, retained.searchLandingTarget?.revision == target.revision else { return }
        retained.searchLandingTarget = nil
        if let renderID {
            let rowID = ChatTranscriptView.containerID(for: renderID)
            followLatch.isFollowing = false
            restoredReadingRowID = rowID
            retained.searchLandingRowID = rowID
            searchLandingRowID = rowID
        }
        isResolvingSearchLanding = false
    }

    /// Only the first call ends anything: the launch and this window's open each end once.
    private func traceTranscriptReady(_ outcome: DisplayPhaseOutcome) {
        DisplayPhaseTrace.chatReady(sessionID: session.sessionId, in: sessionOpenTrace, outcome, rows: viewModel.messages.count)
    }

    private func loadOlderMessages(beforePrepend: @MainActor () -> Void) async -> Bool {
        if find == nil { followLatch.isFollowing = false }
        if find == nil, !isReadingOlderTranscript {
            withAnimation(ChatMotion.quickState(reduceMotion: reduceMotion)) {
                isReadingOlderTranscript = true
            }
        }

        let didLoad = await viewModel.loadOlderMessages(modelContext: modelContext, beforePrepend: beforePrepend)
        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }

        return didLoad
    }

    private func submitGoalDraft(_ submittedGoal: String) async {
        await submitGoal(submittedGoal, clearsDraftOnSuccess: true)
    }

    private func submitGoalCommand(_ command: String) async {
        await submitGoal(command, clearsDraftOnSuccess: false)
    }

    private func submitGoal(_ args: String, clearsDraftOnSuccess: Bool) async {
        prepareTranscriptForExplicitSend()

        let didSubmit = await viewModel.submitGoal(args: args, modelContext: modelContext)
        if didSubmit, clearsDraftOnSuccess {
            goalDraft = ""
        }

        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }
    }

    private func submitClarification(_ response: String? = nil, promptID: String) async {
        guard viewModel.pendingActionCoordinator.clarificationPrompt?.id == promptID,
              !viewModel.isViewingCachedData, !viewModel.isComposerReadOnly else { return }
        let didRespond: Bool
        if let response {
            didRespond = await viewModel.pendingActionCoordinator.respondToClarification(response)
        } else {
            didRespond = await viewModel.pendingActionCoordinator.submitClarificationDraft(promptID: promptID)
        }
        if didRespond {
            ChatHaptics.clarificationSubmitted(isEnabled: isHapticsEnabled)
        }
    }

    /// Sends the draft; `command` (a side question or background task from Send's long-press menu) sends it
    /// as that slash command. During a reply it sends with `behavior` (Ctrl+Return's alternate or the menu's
    /// choice), or else the stored setting; a chosen behavior sends a slash-led draft as text rather than running it.
    private func sendDraftMessage(as command: String? = nil, behavior: StreamingSendBehavior? = nil) async {
        guard viewModel.pendingActionCoordinator.clarificationPrompt == nil, !viewModel.isSubmittingMessage else { return }
        let submittedDraft = draftMessage
        let submittedDraftRevision = draftRevision
        let submissionGeneration = sessionStartGeneration
        let shouldRestoreFocusAfterSend = composerIsFocused
        let commandText = command.map { "/\($0) \(submittedDraft)" } ?? submittedDraft
        let sendsWithChosenBehavior = behavior != nil && viewModel.activeStreamID != nil
        let parsedSlash = SlashCommandExecutor.parse(commandText, catalog: viewModel.agentCommands)

        if !sendsWithChosenBehavior, viewModel.ownerAttachment == nil,
           parsedSlash?.command?.handler == .clientSide(.new),
           let url = TalariaDeepLink.newChatURL {
            reconcileConsumedDraft(submittedDraft, submittedDraftRevision: submittedDraftRevision)
            openURL(url)
            return
        }

        var pendingSlash: ParsedSlashCommand?
        if needsSessionStart, parsedSlash != nil {
            if parsedSlash?.messageForIdleSend != nil {
                pendingSlash = parsedSlash
            } else {
                guard await startPendingSession(), submissionGeneration == sessionStartGeneration else { return }
            }
        }

        // An owner chat's slash text goes to its owner as typed (TAL-1043).
        if pendingSlash == nil, !sendsWithChosenBehavior, viewModel.ownerAttachment == nil, let parsedSlash {
            let parsedCommand = parsedSlash.command
            // A typed command leaves the composer whatever its result, so it leaves as it is sent, like a message,
            // rather than after a long one (/compress, a server-run /refine) finishes.
            if command != nil || parsedCommand != nil || parsedSlash.runsOnServer {
                reconcileConsumedDraft(submittedDraft, submittedDraftRevision: submittedDraftRevision)
            }
            let result = await SlashCommandExecutor.execute(text: commandText, viewModel: viewModel)
            guard submissionGeneration == sessionStartGeneration else { return }
            if command != nil, !result.isSuccessfulSubmission, result != .sendAsMessage {
                restoreUnacceptedDraft(submittedDraft, submittedDraftRevision: submittedDraftRevision)
            }
            handleSlashExecutionResult(
                result,
                parsedCommand: parsedCommand,
                submittedDraft: submittedDraft,
                submittedDraftRevision: submittedDraftRevision,
                // A typed command leaves the composer either way; a menu send that fails keeps the draft to retry.
                consumesDraft: command == nil || result.isSuccessfulSubmission
            )

            if result != .sendAsMessage {
                if let lastError = viewModel.lastError {
                    onAPIError(lastError)
                }
                return
            }
        }

        let didStart: Bool
        var notificationSubmission: NotificationOffer.Submission?
        if viewModel.activeStreamID != nil {
            prepareTranscriptForExplicitSend()
            let behavior = behavior ?? StreamingSendBehavior.storedValue(streamingSendBehaviorRawValue)
            notificationSubmission = .streaming(behavior)
            reconcileConsumedDraft(submittedDraft, submittedDraftRevision: submittedDraftRevision)
            let result = await viewModel.submitStreamingMessage(submittedDraft, behavior: behavior)
            guard submissionGeneration == sessionStartGeneration else { return }
            if !result.isSuccessfulSubmission {
                restoreUnacceptedDraft(submittedDraft, submittedDraftRevision: submittedDraftRevision)
            }
            handleSlashExecutionResult(
                result,
                // Each behavior's raw value names its slash command.
                parsedCommand: SlashCommandCatalog.command(named: behavior.rawValue),
                submittedDraft: submittedDraft,
                submittedDraftRevision: submittedDraftRevision,
                consumesDraft: result.isSuccessfulSubmission
            )
            didStart = result.isSuccessfulSubmission
        } else {
            didStart = await sendStandardMessage(
                submittedDraft,
                submittedDraftRevision: submittedDraftRevision,
                pendingSlash: pendingSlash,
                onRunStarted: { notificationSubmission = parsedSlash == nil ? .composer : .slashCommand }
            )
        }

        guard submissionGeneration == sessionStartGeneration else { return }
        if didStart {
            ChatHaptics.messageSent(isEnabled: isHapticsEnabled)
            if shouldRestoreFocusAfterSend {
                requestComposerFocusIfPossible()
            } else {
                composerIsFocused = false
            }
            if let notificationSubmission {
                considerNotificationOffer(after: notificationSubmission, generation: submissionGeneration)
            }
        }

        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }
    }

    private func sendVoiceNote(audioData: Data, filename: String) async {
        guard viewModel.pendingActionCoordinator.clarificationPrompt == nil else { return }
        prepareTranscriptForExplicitSend()
        let generation = sessionStartGeneration

        let waitForSession: (@MainActor () async -> Bool)?
        if needsSessionStart { waitForSession = { await startPendingSession() } }
        else { waitForSession = nil }
        let outcome = await viewModel.sendVoiceNote(
            audioData: audioData,
            filename: filename,
            modelContext: modelContext,
            waitForSession: waitForSession,
            onRunStarted: { considerNotificationOffer(after: .composer, generation: generation) }
        )

        if outcome.didStart {
            onConversationStarted()
            ChatHaptics.messageSent(isEnabled: isHapticsEnabled)
        }

        if let error = outcome.error {
            onAPIError(error)
        }
    }

    private func considerNotificationOffer(after submission: NotificationOffer.Submission, generation: Int) {
        guard submission.canOffer, isNotificationOfferSceneActive, generation == sessionStartGeneration,
              !UserDefaults.standard.bool(forKey: NotificationOffer.hasOfferedKey) else { return }
        Task {
            let authorizationStatus = await ResponseCompletionNotificationService.authorizationStatus()
            guard isNotificationOfferSceneActive, generation == sessionStartGeneration else { return }
            guard let offer = NotificationOffer.claim(
                after: submission, authorizationStatus: authorizationStatus,
                relayConnected: TalariaRelayConfigurationStore.operationalCredentials(for: server) != nil
            ) else { return }
            notificationOffer = offer
        }
    }

    private func notificationOfferPresentation(_ offer: NotificationOffer) -> Alert {
        let action = offer == .relay ? String(localized: "Turn On") : String(localized: "Notify Me")
        return Alert(
            title: Text("Get notified when Hermes finishes or needs you?"),
            primaryButton: .default(Text(action)) { Task { await enableNotificationOffer(offer) } },
            secondaryButton: .cancel(Text("Not Now"))
        )
    }

    private func enableNotificationOffer(_ offer: NotificationOffer) async {
        let registrationID = offer == .relay
            ? TalariaRelayConfigurationStore.operationalCredentials(for: server)?.deviceRegistrationID : nil
        let enabled = await offer.enable(whileCurrent: {
            offer == .local || (registrationID != nil &&
                TalariaRelayConfigurationStore.operationalCredentials(for: server)?.deviceRegistrationID == registrationID)
        })
        if enabled {
            await TalariaAggregateLiveActivityManager.shared.refreshAfterNotificationPreferenceChange(registerForRemoteNotifications: true)
        }
    }

    private func sendStandardMessage(
        _ submittedDraft: String,
        submittedDraftRevision: Int,
        pendingSlash: ParsedSlashCommand?,
        onRunStarted: @MainActor @escaping () -> Void
    ) async -> Bool {
        guard !viewModel.isSubmittingMessage else { return false }
        let message = pendingSlash?.messageForIdleSend ?? submittedDraft
        guard !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !viewModel.attachmentCoordinator.composerAttachments.isEmpty
        else {
            return false
        }

        prepareTranscriptForExplicitSend()

        // Reconcile against what the composer actually staged, not against the
        // draft's whole record set. A record that is not staged — awaiting a
        // re-upload retry, or not yet reached by an in-flight restore — was
        // never carried by this send, so its durable copy must survive.
        let stagedIDs = Set(viewModel.attachmentCoordinator.composerAttachments.map(\.id))
        pendingSubmissionAttachmentIDs = stagedIDs
        syncDraftAttachments()
        let submittedRecords = lastSyncedDraftAttachments
        let restoredIDs = Set(submittedRecords.map(\.id))
        var sessionFileIDs = Set<UUID>()
        writeComposerDraft(submittedDraft)
        draftMessage = ""

        let generation = sessionStartGeneration
        let isFirstSend = startSession != nil && retained?.didStartConversation != true
        let awaitedSession = needsSessionStart
        if awaitedSession {
            pendingFirstDraft = submittedDraft
        }
        let waitForSession: (@MainActor () async -> Bool)?
        if awaitedSession {
            waitForSession = {
                guard await startPendingSession() else { return false }
                // Startup loads the current catalog; do not execute a command that it no longer supports.
                if pendingSlash != nil,
                   SlashCommandExecutor.parse(submittedDraft, catalog: viewModel.agentCommands)?.messageForIdleSend != message {
                    viewModel.setSendErrorMessage(String(localized: "Check the command and try again."))
                    return false
                }
                return true
            }
        } else {
            waitForSession = nil
        }
        let didStart = await viewModel.sendMessage(
            message,
            modelContext: modelContext,
            waitForSession: waitForSession,
            sessionAttachments: {
                let files = (viewModel.attachmentCoordinator.sessionStartupAttachments + viewModel.attachmentCoordinator.composerAttachments).filter {
                    restoredIDs.contains($0.id) || initialImportedAttachmentIDs.contains($0.id)
                }
                sessionFileIDs = Set(files.map(\.id))
                if awaitedSession {
                    pendingSubmissionAttachmentIDs.formUnion(sessionFileIDs)
                    syncDraftAttachments()
                }
                return files
            },
            onRunStarted: onRunStarted
        )
        if didStart {
            if let draftTextWriteID {
                draftStore.consumeAcceptedSubmission(
                    textWriteID: draftTextWriteID,
                    currentText: draftMessage,
                    attachmentIDs: stagedIDs.union(sessionFileIDs)
                )
            }
            onConversationStarted()
        }
        if awaitedSession { pendingFirstDraft = nil }
        if !didStart, isFirstSend, sessionStart == nil {
            // The composer's status line shows a send error.
            failSessionStart(viewModel.sendErrorMessage == nil ? String(localized: "Couldn't send the message. Try again.") : nil)
        }
        pendingSubmissionAttachmentIDs = []
        guard generation == sessionStartGeneration else { return didStart }
        if !didStart, awaitedSession, draftRevision != submittedDraftRevision {
            // Keep the failed first prompt retryable after newer typing, using the existing returned-text path.
            restoreUnacceptedDraft(submittedDraft, submittedDraftRevision: submittedDraftRevision)
        }
        if didStart {
            draftAttachmentsPendingRetry = ChatDraftSendReconciliation.outcome(
                draftRecords: submittedRecords,
                stagedAttachmentIDs: stagedIDs.union(sessionFileIDs)
            ).retained
            // The write receipt owns persistence; this view must not overwrite a moved or newer draft.
            syncDraftAttachments(persists: false)
            return true
        }
        draftMessage = draftStore.resolveSubmission(
            submittedText: submittedDraft,
            currentText: draftMessage,
            didStart: didStart,
            draftWasEdited: draftRevision != submittedDraftRevision,
            for: draftKey
        )
        writeComposerDraft(draftMessage)
        return didStart
    }

    private func writeComposerDraft(_ text: String) {
        draftTextWriteID = draftStore.setDraft(text, for: draftKey)
    }

    private func draftText(appending text: String) -> String {
        let draft = draftMessage.trimmingCharacters(in: .whitespacesAndNewlines)
        return draft.isEmpty ? text
            : "\(draftMessage.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression))\n\n\(text)"
    }

    private func persistComposerDraft() {
        let text: String
        if let pendingFirstDraft, !pendingFirstDraft.isEmpty { text = draftText(appending: pendingFirstDraft) }
        else { text = draftMessage }
        writeComposerDraft(text)
    }

    private func appendReturnedComposerText(_ text: String) {
        draftMessage = draftText(appending: text)
        writeComposerDraft(draftMessage)
    }

    private func restoreUnacceptedDraft(_ submittedDraft: String, submittedDraftRevision: Int) {
        let current = draftMessage
        draftMessage = draftStore.resolveSubmission(
            submittedText: submittedDraft,
            currentText: current,
            didStart: false,
            draftWasEdited: draftRevision != submittedDraftRevision,
            for: draftKey
        )
        if draftRevision != submittedDraftRevision, !submittedDraft.isEmpty {
            appendReturnedComposerText(submittedDraft)
        }
    }

    private func reconcileRemovedFork(_ removingSessionIDs: Set<String>) {
        if let fork = forkedSession, let id = fork.sessionId, removingSessionIDs.contains(id) {
            removedForkedSession = fork
            forkedSession = nil
        }
        if let removed = removedForkedSession, let id = removed.sessionId, !removingSessionIDs.contains(id) {
            if forkedSession == nil, sessionActions?.viewModel.shouldRestoreSessionAfterRemoval(id) == true {
                forkedSession = removed
            }
            removedForkedSession = nil
        }
    }

    private func handleSlashExecutionResult(
        _ result: SlashCommandExecutionResult,
        parsedCommand: SlashCommand?,
        submittedDraft: String,
        submittedDraftRevision: Int,
        consumesDraft: Bool = true
    ) {
        switch result {
        case .executed(let message):
            if let message {
                if shouldRenderAsLocalNotice(parsedCommand) {
                    viewModel.showNotice(message)
                } else {
                    viewModel.appendLocalAssistantMessage(message)
                }
            }
            if consumesDraft {
                reconcileConsumedDraft(
                    submittedDraft,
                    submittedDraftRevision: submittedDraftRevision
                )
            }
        case .openedSession(let session):
            forkedSession = session
            if consumesDraft {
                reconcileConsumedDraft(
                    submittedDraft,
                    submittedDraftRevision: submittedDraftRevision
                )
            }
        case .unsupported(let friendlyMessage):
            viewModel.setSendErrorMessage(friendlyMessage)
            if consumesDraft {
                reconcileConsumedDraft(
                    submittedDraft,
                    submittedDraftRevision: submittedDraftRevision
                )
            }
        case .needsSubArg:
            viewModel.setSendErrorMessage(String(localized: "Choose a slash command or continue typing."))
        case .sendAsMessage:
            break
        }
    }

    private func shouldRenderAsLocalNotice(_ command: SlashCommand?) -> Bool {
        command?.handler == .serverSide(.compress) ||
            command?.handler == .serverSide(.queue) ||
            command?.handler == .serverSide(.steer) ||
            command?.handler == .serverSide(.interrupt) ||
            command?.handler == .serverSide(.background)
    }

    private var draftKey: ChatDraftKey {
        // A new chat's draft lives under the new-chat key until its session exists (TAL-636).
        session.sessionId == nil
            ? .newChat(server: server, window: newChatDraftWindow) : .session(server: server, session: session)
    }

    // The body's presentation bindings are properties: inline in its modifier chain, each took the type checker
    // thousands of passes (TAL-2470).
    private var decisionReviewIsPresented: Binding<Bool> {
        Binding(isPresent: $openedDecisionReviewID)
    }

    private var terminalIsPresented: Binding<Bool> {
        Binding(isPresent: $openedTerminal)
    }

    private var deepTruncateConfirmationIsPresented: Binding<Bool> {
        Binding(isPresent: isEditSheetOnScreen ? nil : viewModel.deepTruncateConfirmation) { viewModel.cancelDeepTruncate() }
    }

    private var clearConversationIsPresented: Binding<Bool> {
        Binding(
            get: { viewModel.isConfirmingClear },
            set: { if !$0 { viewModel.cancelClearConversation() } }
        )
    }

    /// The open question's answer, read by the composer while it shows; its edits go through `editComposerDraft`.
    private var clarificationDraftBinding: Binding<String> {
        Binding(get: { viewModel.pendingActionCoordinator.clarificationDraftResponse }, set: { _ in })
    }

    private func editComposerDraft(
        _ newValue: String,
        promptID: String?,
        modelPreferences: SettingsModelPickerViewModel?
    ) {
        // UIKit and voice callbacks can outlive the input they belong to.
        guard promptID == viewModel.pendingActionCoordinator.clarificationPrompt?.id else { return }
        viewModel.clearComposerErrors(modelPreferences: modelPreferences)
        if let promptID {
            viewModel.pendingActionCoordinator.setClarificationDraftResponse(newValue, promptID: promptID)
            draftWriteRevision &+= 1
        } else {
            draftMessage = newValue
            draftRevision &+= 1
            persistComposerDraft()
        }
    }

    private func hydrateDraftIfNeeded() async {
        guard !didHydrateDraft else { return }
        let textBeforeHydration = draftMessage
        let persistedDraft = await draftStore.draft(for: draftKey)
        guard !Task.isCancelled else { return }

        let appliesInitialDraft = hasInitialDraft && retained?.hasAppliedInitialDraft != true
        if appliesInitialDraft { retained?.hasAppliedInitialDraft = true }
        // An edit blocks stale text restoration, but attachment hydration must still finish.
        if draftMessage == textBeforeHydration {
            if appliesInitialDraft {
                writeComposerDraft(textBeforeHydration)
            } else if let persistedDraft {
                draftMessage = persistedDraft.text
            }
        }
        didHydrateDraft = true
        lastSyncedDraftAttachments = persistedDraft?.attachments ?? []
        // A taken-over chat still holds its voice note and attachments.
        guard !resumesLoadedChat else { return }

        if let voiceNote = persistedDraft?.voiceNote { await viewModel.restoreVoiceNote(voiceNote) }
        restoredDraftSettings = persistedDraft?.settings
        if let persistedDraft, !persistedDraft.attachments.isEmpty {
            // Hold the sync gate now and restore later: re-uploading staged
            // files is network work and must not delay the transcript.
            isRestoringDraftAttachments = true
            draftAttachmentsAwaitingRestore = persistedDraft.attachments
        }
    }

    private func restoreDraftAttachmentsIfNeeded() async {
        let records = draftAttachmentsAwaitingRestore
        guard !records.isEmpty else { return }
        draftAttachmentsAwaitingRestore = []
        await restoreDraftAttachments(records)
    }

    /// Rebuilds the composer's staged attachments from a persisted draft by
    /// re-uploading each record's durable local copy against this session. The
    /// persisted server path is never trusted: uploads live in a per-session
    /// inbox the server deletes with the session, so only the app-owned copy
    /// is a sound restore source. Records whose copy is missing are dropped
    /// (with a notice); records whose re-upload fails stay in the draft and
    /// retry on a later open. The rest of the draft loads either way.
    private func restoreDraftAttachments(_ records: [ChatDraftAttachment]) async {
        var pendingRetry: [ChatDraftAttachment] = []
        var unrecoverableCount = 0
        var wasCancelled = false

        for (offset, record) in records.enumerated() {
            guard lastSyncedDraftAttachments.contains(where: { $0.id == record.id }) else { continue }
            if Task.isCancelled {
                // Leaving the chat mid-restore is not a restore failure. Every
                // record from here on is untried, so carry the whole remainder
                // into the retry set: the sync below is authoritative, and
                // anything missing from it would be dropped from the draft and
                // later swept from disk.
                wasCancelled = true
                pendingRetry.append(contentsOf: records[offset...].filter { record in
                    lastSyncedDraftAttachments.contains { $0.id == record.id }
                })
                break
            }
            guard let fileName = record.file else {
                // Tolerate an older or partially corrupt record that predates
                // the durable-staging invariant.
                unrecoverableCount += 1
                continue
            }

            let data: Data
            do {
                data = try await draftAttachmentStore.data(named: fileName)
            } catch {
                // Only a copy that is genuinely gone is dropped. Any other
                // read failure keeps the record so a later open can retry it.
                switch ChatDraftAttachmentReadFailure.classify(error) {
                case .unrecoverable:
                    unrecoverableCount += 1
                case .transient:
                    pendingRetry.append(record)
                }
                continue
            }

            let uploaded = await viewModel.attachmentCoordinator.reuploadDraftAttachment(data: data, draftAttachment: record)
            guard lastSyncedDraftAttachments.contains(where: { $0.id == record.id }) else { continue }
            // A visible failed row already owns its durable copy and retry action.
            if uploaded == nil, !viewModel.attachmentCoordinator.composerAttachments.contains(where: { $0.id == record.id }) {
                pendingRetry.append(record)
            }
        }

        isRestoringDraftAttachments = false
        draftAttachmentsPendingRetry = pendingRetry
        // Authoritative sync after restore: persists the restored set plus the
        // retry union, and drops unrecoverable records from the draft.
        syncDraftAttachments()

        // Report only a real restore outcome. A cancelled pass has nothing to
        // say, and its view is going away regardless.
        guard !wasCancelled else { return }
        if !pendingRetry.isEmpty || unrecoverableCount > 0 {
            viewModel.attachmentCoordinator.setUploadAttachmentError(
                draftRestoreFailureMessage(retryCount: pendingRetry.count, droppedCount: unrecoverableCount)
            )
        }
    }

    /// Copy uses catalog plural variations rather than a hand-branched
    /// singular/plural, so languages whose plural rules differ from English
    /// still read correctly. The mixed case avoids a two-number sentence.
    private func draftRestoreFailureMessage(retryCount: Int, droppedCount: Int) -> String {
        switch (retryCount > 0, droppedCount > 0) {
        case (true, false):
            return String(localized: "Couldn't restore \(retryCount) saved attachments yet. They're still saved in this draft.")
        case (false, true):
            return String(localized: "\(droppedCount) saved attachments are no longer available and were removed from this draft.")
        default:
            return String(localized: "Some saved attachments couldn't be restored. Check this draft's attachments before sending.")
        }
    }

    /// Mirrors the composer's staged attachments into the persisted draft.
    /// Saved records that could not be staged are unioned back in so a
    /// mid-restore or post-restore sync can't silently drop them. Gated during
    /// hydration/restore so an empty or partial composer never overwrites the
    /// persisted set.
    private func syncDraftAttachments(persists: Bool = true) {
        guard didHydrateDraft, !isRestoringDraftAttachments else { return }
        // Only records backed by a durable copy are persisted. Without one the
        // record could never be restored, and keeping it would hold the draft
        // alive just to report the attachment as lost on the next open.
        let pendingRecords = viewModel.attachmentCoordinator.composerAttachments
            .map(ChatDraftAttachment.init(pending:))
            .filter { $0.file != nil }
        let retryRecords = draftAttachmentsPendingRetry.filter { retry in
            !pendingRecords.contains(where: { $0.id == retry.id })
        }
        let stagedAndRetryIDs = Set((pendingRecords + retryRecords).map(\.id))
        let heldRecords = lastSyncedDraftAttachments.filter {
            pendingSubmissionAttachmentIDs.contains($0.id) && !stagedAndRetryIDs.contains($0.id)
        }
        let records = pendingRecords + retryRecords + heldRecords
        lastSyncedDraftAttachments = records
        if persists { draftStore.setAttachments(records, for: draftKey) }
    }

    /// Snapshots the effective composer settings into the draft whenever they
    /// change. Only new-chat contexts snapshot: an existing session's
    /// configuration is owned by the server and is never re-applied from a
    /// draft, so persisting it would just store choices at rest that nothing
    /// reads. Snapshotting here is what lets an abandoned new chat carry its
    /// model/workspace/profile/reasoning picks to the next new chat.
    private func syncDraftSettings(_ settings: ChatDraftSettings) {
        guard didHydrateDraft, restoresDraftSettings else { return }
        draftStore.setSettings(settings, for: draftKey)
    }

    /// The composer choices that make up a draft's settings snapshot, as one
    /// Equatable value so a single `onChange` covers all five.
    private var currentComposerSettings: ChatDraftSettings {
        ChatDraftSettings(
            modelID: viewModel.selectedModelID,
            modelProviderID: viewModel.selectedModelProviderID,
            modelOptionID: viewModel.selectedModelOptionID,
            reasoningEffort: viewModel.selectedReasoningEffort,
            profileName: viewModel.selectedProfileName,
            workspacePath: viewModel.selectedWorkspacePath
        )
    }

    /// New-chat only. The view owns the one-shot restore trigger while the
    /// model owns validation, interaction fencing, and profile ordering.
    private func applyRestoredDraftSettingsIfNeeded(
        expectedInteractionGeneration: Int
    ) async {
        guard restoresDraftSettings, !didApplyRestoredDraftSettings else { return }
        didApplyRestoredDraftSettings = true
        guard let settings = restoredDraftSettings, !Task.isCancelled else { return }
        await viewModel.restoreDraftSettings(
            settings,
            expectedInteractionGeneration: expectedInteractionGeneration
        )
    }

    private func reconcileConsumedDraft(
        _ submittedDraft: String,
        submittedDraftRevision: Int
    ) {
        draftMessage = draftStore.resolveConsumedInput(
            submittedText: submittedDraft,
            currentText: draftMessage,
            draftWasEdited: draftRevision != submittedDraftRevision,
            for: draftKey
        )
    }

    private func flushDraftsBestEffort() {
        Task {
            try? await draftStore.flush()
        }
    }

    private func cancelStream() async {
        guard viewModel.pendingActionCoordinator.clarificationPrompt == nil else { return }
        let didCancel = await viewModel.cancelActiveStream()
        if didCancel {
            ChatHaptics.streamCancelled(isEnabled: isHapticsEnabled)
        }

        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }
    }

    private func forkFromMessage(_ context: MessageActionContext) async {
        let session = await viewModel.forkFromMessage(context, modelContext: modelContext)

        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }

        if let session {
            forkedSession = session
        }
    }

    private func openPendingProfileChat() {
        guard let name = pendingProfileSelection?.normalizedName,
              let url = TalariaDeepLink.newChatInProfileURL(profileName: name) else { return }
        pendingProfileSelection = nil
        openURL(url)
    }

    private func handleProfileSelection(_ profile: ProfileSummary) {
        guard viewModel.pendingActionCoordinator.clarificationPrompt == nil else { return }
        viewModel.markComposerConfigurationInteraction()
        if viewModel.isSelectedProfile(profile) {
            return
        }

        if !viewModel.hasSession || viewModel.messages.isEmpty {
            Task { await switchProfile(profile, startNewSession: false) }
        } else {
            pendingProfileSelection = profile
            showProfileNewSessionConfirmation = true
        }
    }

    private func switchProfile(_ profile: ProfileSummary, startNewSession: Bool) async {
        let outcome = await viewModel.switchProfile(
            profile,
            startNewSession: startNewSession,
            recordsInteraction: false
        )
        pendingProfileSelection = nil

        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }

        if outcome != nil, !viewModel.hasSession, let newChatModeOwner {
            await newChatModeOwner.loadActiveProfile()
            await newChatModeOwner.loadExecutionModes()
        }

        if outcome != nil {
            ChatHaptics.configurationSelected(isEnabled: isHapticsEnabled)
        }

        if let session = outcome?.session {
            forkedSession = session
        }
    }

    /// All imports stage their complete selection before this one sequential network drain.
    private func stageAttachments<Item>(
        _ items: [Item],
        onStaged: (Int, PendingAttachment) -> Void = { _, _ in },
        load: @MainActor (Item) async throws -> (data: Data, filename: String, preview: Data?)
    ) async {
        guard viewModel.pendingActionCoordinator.clarificationPrompt == nil else { return }
        let context = viewModel.attachmentStagingContext
        stagingAttachmentBatches += 1
        defer { stagingAttachmentBatches -= 1 }
        var ids: [UUID] = []
        for (index, item) in items.enumerated() {
            guard !Task.isCancelled, context == viewModel.attachmentStagingContext else { return }
            do {
                let file = try await load(item)
                guard !Task.isCancelled, context == viewModel.attachmentStagingContext else { return }
                if let attachment = await viewModel.attachmentCoordinator.stageAttachment(data: file.data, filename: file.filename, previewData: file.preview) {
                    ids.append(attachment.id)
                    onStaged(index, attachment)
                }
            } catch { viewModel.attachmentCoordinator.setUploadAttachmentError(error.localizedDescription) }
        }
        guard context == viewModel.attachmentStagingContext else { return }
        await viewModel.attachmentCoordinator.uploadStagedAttachments(ids: ids)
    }

    private func uploadInitialAttachmentsIfNeeded() async {
        // Once staged, imports live in the coordinator rather than the raw import buffer.
        // Startup Retry must reuse that durable owner and its sequential upload drain.
        let failedImports = viewModel.attachmentCoordinator.composerAttachments.filter {
            guard initialImportedAttachmentIDs.contains($0.id), case .failed = $0.uploadPhase else { return false }
            return true
        }
        for attachment in failedImports {
            guard !Task.isCancelled else { return }
            await viewModel.attachmentCoordinator.retryPendingAttachment(id: attachment.id)
        }
        guard !didUploadInitialAttachments, !initialAttachments.isEmpty else { return }
        viewModel.attachmentCoordinator.setUploadAttachmentError(nil)
        let imports = initialAttachments
        var stagedIndices = Set<Int>()
        await stageAttachments(imports, onStaged: { index, attachment in
            stagedIndices.insert(index)
            initialImportedAttachmentIDs.insert(attachment.id)
        }) { ($0.data, $0.filename, previewData(for: $0)) }
        initialAttachments = imports.enumerated().compactMap { stagedIndices.contains($0.offset) ? nil : $0.element }
        didUploadInitialAttachments = initialAttachments.isEmpty
    }

    private func previewData(for attachment: SharedAttachmentImport) -> Data? {
        if let typeIdentifier = attachment.typeIdentifier,
           UTType(typeIdentifier)?.conforms(to: .image) == true {
            return attachment.data
        }

        let imageExtensions = ["jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "bmp", "tiff", "tif"]
        let fileExtension = URL(fileURLWithPath: attachment.filename).pathExtension.lowercased()
        return imageExtensions.contains(fileExtension) ? attachment.data : nil
    }

    private func handlePhotoSelection(_ item: PhotosPickerItem) async {
        await stageAttachments([item]) { item in
            guard let picked = try await item.loadTransferable(type: Data.self),
                  let image = await ImagePreviewDownsampler.uploadImage(from: picked)
            else { throw PastedFileError.unreadablePhoto }
            return (image.data, "image_\(UUID().uuidString.prefix(8)).\(image.fileExtension)", image.data)
        }
    }

    private func handleSelectedFileURLs(_ urls: [URL]) async {
        await handlePastedFileURLs(urls)
    }

    private func isFileImporterCancellation(_ error: Error) -> Bool {
        let nsError = error as NSError
        return nsError.domain == NSCocoaErrorDomain
            && nsError.code == CocoaError.Code.userCancelled.rawValue
    }

    private func handlePastedFileProviders(_ providers: [NSItemProvider]) async {
        guard viewModel.pendingActionCoordinator.clarificationPrompt == nil else { return }
        let fileProviders = providers.filter {
            $0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
        }

        guard !fileProviders.isEmpty else {
            viewModel.attachmentCoordinator.setUploadAttachmentError(String(localized: "Paste a copied file to attach it."))
            return
        }

        await stageAttachments(fileProviders) { provider in
            let file = try await loadPastedFile(from: provider)
            return (file.data, file.filename, nil)
        }
    }

    private func handlePastedImageProviders(_ providers: [NSItemProvider]) async {
        guard viewModel.pendingActionCoordinator.clarificationPrompt == nil else { return }
        let imageProviders = providers.filter {
            $0.hasItemConformingToTypeIdentifier(UTType.image.identifier)
        }

        guard !imageProviders.isEmpty else {
            viewModel.attachmentCoordinator.setUploadAttachmentError(String(localized: "Paste a copied image to attach it."))
            return
        }

        await stageAttachments(imageProviders, load: loadAttachment)
    }

    /// Dropped images stage like pasted ones, and everything else like a pasted file, in the drop's order (TAL-1461).
    private func handleDroppedAttachmentProviders(_ providers: [NSItemProvider]) async {
        await stageAttachments(providers, load: loadAttachment)
    }

    /// An image provider loads as a pasted image. Any other loads its contents when it carries them, as Files hands a
    /// dragged file over, and otherwise the file at its URL.
    private func loadAttachment(from provider: NSItemProvider) async throws -> (data: Data, filename: String, preview: Data?) {
        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            let image = try await loadPastedImage(from: provider)
            return (image.data, image.filename, image.data)
        }
        let contentType = provider.registeredTypeIdentifiers.first { UTType($0)?.conforms(to: .url) != true }
        let file = if let contentType {
            try await loadFileRepresentation(from: provider, typeIdentifier: contentType)
        } else {
            try await loadPastedFile(from: provider)
        }
        return (file.data, file.filename, nil)
    }

    private func handlePastedImages(_ images: [UIImage]) async {
        guard viewModel.pendingActionCoordinator.clarificationPrompt == nil else { return }
        guard !images.isEmpty else {
            viewModel.attachmentCoordinator.setUploadAttachmentError(String(localized: "Paste a copied image to attach it."))
            return
        }

        await stageAttachments(images) { image in
            guard let data = image.jpegData(compressionQuality: 0.92) ?? image.pngData() else { throw PastedFileError.unreadableURL }
            return (data, Self.pastedImageFilename(), data)
        }
    }

    private func loadPastedFile(from provider: NSItemProvider) async throws -> PastedFile {
        let suggestedName = provider.suggestedName

        return try await withCheckedThrowingContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, error in
                if let error {
                    continuation.resume(throwing: error)
                    return
                }

                guard let url = Self.pastedFileURL(from: item) else {
                    continuation.resume(throwing: PastedFileError.unreadableURL)
                    return
                }

                do {
                    let file = try Self.loadPastedFile(from: url, suggestedName: suggestedName)
                    continuation.resume(returning: file)
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    /// A copy of the provider's file, read before the provider removes it (TAL-1461).
    private func loadFileRepresentation(from provider: NSItemProvider, typeIdentifier: String) async throws -> PastedFile {
        let suggestedName = provider.suggestedName

        return try await withCheckedThrowingContinuation { continuation in
            _ = provider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, error in
                guard let url else {
                    continuation.resume(throwing: error ?? PastedFileError.unreadableURL)
                    return
                }
                // The copy has a generic name; the item's own is its suggested name, which may lack the extension.
                continuation.resume(with: Result {
                    let file = try Self.loadPastedFile(from: url, suggestedName: nil)
                    guard let suggestedName, !suggestedName.isEmpty else { return file }
                    let filename = URL(fileURLWithPath: suggestedName).pathExtension.isEmpty && !url.pathExtension.isEmpty
                        ? "\(suggestedName).\(url.pathExtension)"
                        : suggestedName
                    return PastedFile(data: file.data, filename: filename)
                })
            }
        }
    }

    private func handlePastedFileURLs(_ urls: [URL]) async {
        guard viewModel.pendingActionCoordinator.clarificationPrompt == nil else { return }
        let fileURLs = urls.filter(\.isFileURL)

        guard !fileURLs.isEmpty else {
            viewModel.attachmentCoordinator.setUploadAttachmentError(String(localized: "Paste a copied file to attach it."))
            return
        }

        await stageAttachments(fileURLs) { url in
            let file = try Self.loadPastedFile(from: url, suggestedName: nil)
            return (file.data, file.filename, nil)
        }
    }

    /// Reads no view state, so the item provider's completion queue may call it (TAL-1682).
    private nonisolated static func loadPastedFile(from url: URL, suggestedName: String?) throws -> PastedFile {
        let didStartAccessing = url.startAccessingSecurityScopedResource()
        defer {
            if didStartAccessing {
                url.stopAccessingSecurityScopedResource()
            }
        }

        try validateAttachmentSize(for: url)
        let data = try Data(contentsOf: url)
        let filename = url.lastPathComponent.isEmpty
            ? suggestedName ?? "pasted-file"
            : url.lastPathComponent
        return PastedFile(data: data, filename: filename)
    }

    private nonisolated static func validateAttachmentSize(for url: URL) throws {
        let values = try url.resourceValues(forKeys: [.fileSizeKey])
        guard let size = values.fileSize,
              size > PendingAttachment.maximumUploadBytes
        else {
            return
        }

        let filename = url.lastPathComponent.isEmpty ? String(localized: "Selected file") : url.lastPathComponent
        throw PastedFileError.fileTooLarge(filename: filename)
    }

    private func loadPastedImage(from provider: NSItemProvider) async throws -> PastedFile {
        let suggestedName = provider.suggestedName
        let typeIdentifier = provider.registeredTypeIdentifiers.first { identifier in
            guard let type = UTType(identifier) else { return false }
            return type.conforms(to: .image)
        } ?? UTType.image.identifier

        return try await withCheckedThrowingContinuation { continuation in
            provider.loadDataRepresentation(forTypeIdentifier: typeIdentifier) { data, error in
                if let error {
                    continuation.resume(throwing: error)
                    return
                }

                guard let data else {
                    continuation.resume(throwing: PastedFileError.unreadableImage)
                    return
                }

                continuation.resume(
                    returning: PastedFile(
                        data: data,
                        filename: Self.pastedImageFilename(suggestedName: suggestedName)
                    )
                )
            }
        }
    }

    private nonisolated static func pastedImageFilename(suggestedName: String? = nil) -> String {
        if let suggestedName,
           !suggestedName.isEmpty,
           !URL(fileURLWithPath: suggestedName).pathExtension.isEmpty {
            return suggestedName
        }

        return "image_\(Int(Date().timeIntervalSince1970))_\(UUID().uuidString.prefix(4)).jpg"
    }

    private nonisolated static func pastedFileURL(from item: NSSecureCoding?) -> URL? {
        if let url = item as? URL {
            return url
        }

        if let data = item as? Data {
            return URL(dataRepresentation: data, relativeTo: nil)
        }

        if let string = item as? String {
            return URL(string: string) ?? URL(fileURLWithPath: string)
        }

        return nil
    }

    /// The chat is on screen now: its completions through this instant count as seen.
    private func acknowledgeViewedCompletions() {
        completionAcknowledger.markViewed()
        scheduleCompletionAcknowledgement()
    }

    private func scheduleCompletionAcknowledgement() {
        guard scenePhase == .active, didCompleteInitialAppearance, viewModel.errorMessage == nil,
              !viewModel.isViewingCachedData, let sessionID = session.sessionId else { return }
        if let acknowledgeViewedCompletionsForTesting {
            return completionAcknowledger.schedule(acknowledgeViewedCompletionsForTesting)
        }
        guard let credentials = TalariaRelayConfigurationStore.load() else { return }
        let server = server
        completionAcknowledger.schedule { viewedAt in
            guard let acknowledged = await TalariaCompletionStore.shared.acknowledgeViewedSession(
                publisherURL: server, sessionID: sessionID, through: viewedAt
            ) else { return nil }
            guard !Task.isCancelled, TalariaRelayConfigurationStore.load() == credentials else { return nil }
            // Retry aggregate cleanup on later thread opens even when an earlier
            // acknowledgement succeeded but its snapshot request failed.
            await AgentLiveActivityManager.shared.reconcileAcknowledgedCompletions(
                acknowledged, credentials: credentials, viewedPublisherURL: server,
                viewedSessionID: sessionID, through: viewedAt
            )
            try? await TalariaAggregateLiveActivityManager.shared.reconcileAfterAcknowledgement(credentials: credentials)
            return acknowledged
        }
    }

    private func handleScenePhaseChange(_ phase: ScenePhase) {
        if phase != .active {
            completionAcknowledger.cancel()
            flushDraftsBestEffort()
            viewModel.reportViewedAgainIfReported()
        }

        switch phase {
        case .background:
            viewModel.persistTranscript(modelContext: modelContext)
            if viewModel.activeStreamID != nil {
                beginResponseCompletionBackgroundTask()
            }
        case .active:
            viewModel.refreshListenPlaybackProgressAfterSceneActivation()
            endResponseCompletionBackgroundTask()
            // Back from an authorization link: the owner looks now, not at its next tick.
            Task { await viewModel.pendingActionCoordinator.wakeConnectionOperation() }
            Task {
                await viewModel.reconnectStreamIfNeeded(modelContext: modelContext)
                if completionAcknowledger.viewedThrough != nil {
                    acknowledgeViewedCompletions()
                }

                if let lastError = viewModel.lastError {
                    onAPIError(lastError)
                }
            }
        case .inactive:
            break
        @unknown default:
            break
        }
    }

    private func handleActiveStreamChange(endedStreamID: String? = nil) {
        guard let activeStreamID = viewModel.activeStreamID else {
            activeStreamStatusRefreshTask?.cancel()
            activeStreamStatusRefreshTask = nil

            // A run that ends on screen is seen, so its Live Activity ends here, as Web does (TAL-1553).
            if let endedStreamID {
                completionAcknowledger.runEnded(streamID: endedStreamID, sceneIsActive: scenePhase == .active)
                scheduleCompletionAcknowledgement()
            }

            if responseCompletionNotificationTracker.shouldEndBackgroundTaskOnStreamInactive(
                completionTrigger: viewModel.responseCompletionHapticTrigger
            ) {
                endResponseCompletionBackgroundTask()
            }

            // The agent may have edited files this turn, so refresh git state (status,
            // ahead/behind, branch) once the response finishes — keeps the toolbar badge,
            // Changes row, and commit surfaces in sync without re-entering the chat.
            // Run unconditionally: refreshAfterExternalMutation re-checks /api/git-info first,
            // so it also detects a repo the agent just created (git init/clone) mid-turn.
            Task { await gitAvailabilityViewModel.refreshAfterExternalMutation() }
            return
        }

        startActiveStreamStatusRefreshTask(streamID: activeStreamID)
    }

    private func startActiveStreamStatusRefreshTask(streamID: String) {
        activeStreamStatusRefreshTask?.cancel()
        activeStreamStatusRefreshTask = Task { @MainActor in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard !Task.isCancelled else { return }
                guard viewModel.activeStreamID == streamID else { return }

                if viewModel.isActiveStreamConnectionSuspended {
                    continue
                }

                await viewModel.recoverStaleActiveStreamIfNeeded(modelContext: modelContext)

                guard viewModel.activeStreamID == streamID else { return }
            }
        }
    }

    private func handleResponseCompletionSideEffects() {
        let outcome = viewModel.responseCompletionOutcome
        if outcome == .completed, !viewModel.responseCompletionNeedsTranscriptRefresh {
            viewModel.cacheCompletedResponse(modelContext: modelContext)
        }

        guard let completionContext = responseCompletionNotificationTracker.completionContext(
            completionTrigger: viewModel.responseCompletionHapticTrigger,
            sceneIsActive: scenePhase == .active
        ) else {
            return
        }

        if outcome == .completed {
            ChatHaptics.assistantResponseCompleted(isEnabled: isHapticsEnabled)
        }

        Task { @MainActor in
            defer { endResponseCompletionBackgroundTask() }

            if viewModel.responseCompletionNeedsTranscriptRefresh {
                await loadMessages(isRoutineReconciliation: true)
            }

            await ResponseCompletionNotificationService.scheduleResponseCompletedIfAllowed(
                server: server,
                sessionID: session.sessionId,
                chatTitle: viewModel.displayTitle,
                outcome: outcome,
                preferenceEnabled: isResponseCompletionNotificationsEnabled
                    && !TalariaRelayConfigurationStore.ownsCompletionAlerts(for: server),
                sceneIsActive: completionContext.sceneIsActive
            )
        }
    }

    private func beginResponseCompletionBackgroundTask() {
        guard responseCompletionBackgroundTask == .invalid else { return }

        let taskIdentifier = UIApplication.shared.beginBackgroundTask(withName: "Talaria response completion") {
            Task { @MainActor in
                endResponseCompletionBackgroundTask()
                viewModel.suspendStreamForBackground()
            }
        }

        responseCompletionBackgroundTask = taskIdentifier
        if taskIdentifier == .invalid {
            viewModel.suspendStreamForBackground()
        }
    }

    private func endResponseCompletionBackgroundTask() {
        guard responseCompletionBackgroundTask != .invalid else { return }

        UIApplication.shared.endBackgroundTask(responseCompletionBackgroundTask)
        responseCompletionBackgroundTask = .invalid
    }

    private func scrollToBottom(_ position: ChatTranscriptScrollProxy) {
        // Deliberate jump to the latest content. Snap without animation while a
        // response is streaming so the tap lands immediately instead of racing
        // the short follow animations already chasing incoming tokens.
        scrollToLatestContent(
            position,
            animated: viewModel.activeStreamID == nil,
            isUserInitiated: true
        )
    }

    private func scrollToLatestTranscriptMessage(
        _ position: ChatTranscriptScrollProxy,
        animated: Bool = true,
        isUserInitiated: Bool = false
    ) {
        guard let latestTranscriptMessageID else { return }

        scheduleFollowScroll(
            position,
            targetID: latestTranscriptMessageID,
            anchor: .bottom,
            animated: animated,
            isUserInitiated: isUserInitiated
        )
    }

    private func scrollToLatestContent(
        _ position: ChatTranscriptScrollProxy,
        animated: Bool = true,
        isUserInitiated: Bool = false
    ) {
        guard !viewModel.messages.isEmpty else { return }

        scheduleFollowScroll(
            position,
            targetID: bottomAnchorID,
            anchor: .bottom,
            animated: animated,
            isUserInitiated: isUserInitiated
        )
    }

    private func scheduleFollowScroll(
        _ position: ChatTranscriptScrollProxy,
        targetID: String,
        anchor: UnitPoint,
        animated: Bool,
        isUserInitiated: Bool
    ) {
        // Explicit jumps re-arm the follow latch; automatic follows (streaming
        // tokens, new rows) only run while the latch is already on and no
        // disclosure toggle is settling.
        if isUserInitiated {
            handleFollowEvent(.reset)
        } else if !isFollowingLatestContent {
            recordSuppressedFollow()
            return
        }

        isReadingOlderTranscript = false
        followScrollGeneration += 1
        let generation = followScrollGeneration

        Task { @MainActor in
            await Task.yield()
            try? await Task.sleep(nanoseconds: 16_000_000)
            guard !Task.isCancelled, generation == followScrollGeneration else { return }
            // Re-check at fire time: a drag or a disclosure toggle may have
            // begun during the delay.
            if !isUserInitiated, !isFollowingLatestContent {
                recordSuppressedFollow()
                return
            }

            // Snap (no animation) while inside the cache-first reconcile window so the
            // taller server transcript replacing the cached one doesn't animate a jump
            // (#289). Evaluated at fire time so it's robust to onChange ordering.
            let isCacheFirstSnapWindow = cacheFirstSnapUntil.map { Date() < $0 } ?? false
            let animation: Animation?
            if animated, !isCacheFirstSnapWindow {
                animation = viewModel.activeStreamID != nil
                    ? ChatMotion.streamingFollow(reduceMotion: reduceMotion)
                    : ChatMotion.scrollToLatest(reduceMotion: reduceMotion)
            } else {
                animation = nil
            }
            position.scrollTo(id: targetID, anchor: anchor, animation: animation)
        }
    }

    private func dismissKeyboard() {
        composerIsFocused = false
        UIApplication.shared.sendAction(
            #selector(UIResponder.resignFirstResponder),
            to: nil,
            from: nil,
            for: nil
        )
    }

    private var canFocusComposer: Bool {
        !viewModel.isViewingCachedData
            && !viewModel.attachmentCoordinator.isUploadingAttachment
            && viewModel.attachmentCoordinator.uploadAttachmentErrorMessage == nil
    }

    private func handleInitialAppearanceCompletion() {
        observedInitialAppearance = true
        applyInitialComposerFocusPolicyIfNeeded()
    }

    private func applyInitialComposerFocusPolicyIfNeeded() {
        guard isExplicitNewChat else { return }
        guard !didApplyInitialComposerFocusPolicy else { return }
        guard didCompleteInitialAppearance, isInitialComposerFocusContentReady else { return }

        if viewModel.pendingActionCoordinator.clarificationPrompt != nil || !viewModel.messages.isEmpty {
            didApplyInitialComposerFocusPolicy = true
            return
        }

        guard viewModel.errorMessage == nil, canFocusComposer else { return }
        didApplyInitialComposerFocusPolicy = true
        requestComposerFocusIfPossible()
    }

    private func presentPreviewRestoringComposerFocusIfNeeded(_ present: () -> Void) {
        shouldRestoreComposerFocusAfterPreview = composerIsFocused
        if composerIsFocused {
            composerIsFocused = false
        }
        present()
    }

    private func restoreComposerFocusAfterPreviewIfNeeded() {
        guard shouldRestoreComposerFocusAfterPreview else { return }
        shouldRestoreComposerFocusAfterPreview = false
        requestComposerFocusIfPossible()
    }

    private func requestComposerFocusIfPossible() {
        guard canFocusComposer else { return }
        let promptID = viewModel.pendingActionCoordinator.clarificationPrompt?.id

        Task { @MainActor in
            await Task.yield()
            guard canFocusComposer, viewModel.pendingActionCoordinator.clarificationPrompt?.id == promptID else { return }
            composerIsFocused = true
        }
    }

    private func handleFollowEvent(_ event: ChatScrollPolicy.FollowEvent) {
        guard find == nil else { return }
        viewModel.handleTranscriptScroll(event)
        if event == .userScrollBegin || event == .reset { retained?.searchLandingRowID = nil }
        // A landing may be close enough to the latest message for a layout tick to report the bottom.
        guard retained?.searchLandingRowID == nil else { return }
        // An explicit jump to the live edge — a send or a scroll-to-bottom tap —
        // overrides a disclosure toggle that is still settling. The suspension
        // exists to protect the position the reader just left, and they have now
        // asked to leave it; without this, the edge-triggered follow that the
        // send's own message fires is swallowed and never replayed.
        if event == .reset {
            updateDisclosureSettle { $0.end() }
        }

        let resolved = ChatScrollPolicy.resolveFollow(current: followLatch, event: event)
        if resolved != followLatch {
            followLatch = resolved
        }
        if !resolved.isFollowing {
            updateDisclosureSettle { $0.cancelOwedFollow() }
        } else {
            retained?.readingRowID = nil
        }
    }

    /// The visit opens at the unread rule's row: later rows stop pulling the reader to the latest message, and a rebuilt
    /// view reopens at that row (TAL-1484).
    private func placeReaderAtUnreadRule(_ rowID: String) {
        followLatch.isFollowing = false
        retained?.readingRowID = rowID
    }

    /// Keeps where the reader is, for the view the navigation may rebuild around it (TAL-1477).
    private func recordReadingRow(_ rowID: () -> String?) {
        guard find == nil, let retained, retained.searchLandingRowID == nil else { return }
        retained.readingRowID = followLatch.isFollowing ? nil : rowID()
    }

    /// The transcript ends this suspension when its position hold actually
    /// settles or is cancelled. A fixed timer can expire during lazy measurement.
    /// The latch stays intact, and any suppressed final follow replays afterward.
    private func suspendBottomAnchorForDisclosure() -> () -> Void {
        let generation = disclosureSettle.begin()
        return {
            if disclosureSettle.expire(generation: generation, isFollowing: shouldFollowLatestMessage) {
                followReplayRequest += 1
            }
        }
    }

    private func recordSuppressedFollow() {
        let isFollowing = shouldFollowLatestMessage
        updateDisclosureSettle { $0.recordSuppressedFollow(isFollowing: isFollowing) }
    }

    /// Writes only real changes: scroll reports and stream triggers call in
    /// here continuously, and every state write re-renders the chat.
    private func updateDisclosureSettle(_ change: (inout ChatScrollPolicy.DisclosureSettle) -> Void) {
        var settle = disclosureSettle
        change(&settle)
        if settle != disclosureSettle {
            disclosureSettle = settle
        }
    }

    private func updateScrollMetrics(_ metrics: ChatScrollMetrics) {
        let isStreaming = viewModel.activeStreamID != nil
        let isNearBottom = ChatScrollPolicy.isNearBottom(
            distanceFromBottom: metrics.distanceFromBottom,
            isStreaming: isStreaming
        )
        let wasNearBottom = isScrolledNearBottom
        isScrolledNearBottom = isNearBottom
        if find == nil && metrics.permitsFollowChanges {
            let isAtBottom = ChatScrollPolicy.isAtBottom(distanceFromBottom: metrics.distanceFromBottom)
            let leftSearchAnchor = metrics.didScrollWithoutGesture && retained?.searchLandingRowID != nil
            if leftSearchAnchor { retained?.searchLandingRowID = nil }
            if leftSearchAnchor && isAtBottom {
                handleFollowEvent(.userScrollEnd(isAtBottom: true))
            } else {
                handleFollowEvent(.contentScrolled(
                    isAtBottom: isAtBottom,
                    isUserScrolling: metrics.isUserInteracting,
                    movedAwayFromBottom: metrics.movedAwayFromBottom,
                    wasNearBottom: wasNearBottom
                ))
            }
        }

        if isNearBottom {
            if isReadingOlderTranscript {
                withAnimation(ChatMotion.quickState(reduceMotion: reduceMotion)) {
                    isReadingOlderTranscript = false
                }
            }
        } else if metrics.isUserInteracting || metrics.movedAwayFromBottom {
            // A status-bar tap, VoiceOver, or hardware-keyboard scroll carries the
            // reader away without a touch. It already opts them out of follow, so
            // the composer must collapse with it rather than wait for a drag.
            if !isReadingOlderTranscript,
               ChatScrollPolicy.shouldEnterReadingOlder(
                   distanceFromBottom: metrics.distanceFromBottom,
                   isStreaming: isStreaming
               ) {
                withAnimation(ChatMotion.quickState(reduceMotion: reduceMotion)) {
                    isReadingOlderTranscript = true
                }
            }
        }
    }

    private func prepareTranscriptForExplicitSend() {
        handleFollowEvent(.reset)
        if isReadingOlderTranscript {
            withAnimation(ChatMotion.quickState(reduceMotion: reduceMotion)) {
                isReadingOlderTranscript = false
            }
        }
    }

    private func beginEditMessage(_ context: MessageActionContext) {
        editDraft = context.copyText
        editContext = context
        isEditSheetOnScreen = true
        showEditSheet = true
    }

    private func submitEdit(_ context: MessageActionContext) async {
        editContext = nil

        let success = await viewModel.editMessage(context, newText: editDraft, modelContext: modelContext)

        if success {
            editDraft = ""
        }

        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }
    }

    private func beginRegenerateResponse(_ context: MessageActionContext) {
        Task { await submitRegenerate(context) }
    }

    private func submitRegenerate(_ context: MessageActionContext) async {
        _ = await viewModel.regenerateAssistantResponse(context, modelContext: modelContext)

        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }
    }

    /// TAL-929: the server held the cut; confirming resends it with the flag.
    private func submitDeepTruncate(_ confirmation: DeepTruncateConfirmation) async {
        let success = await viewModel.confirmDeepTruncate(confirmation, modelContext: modelContext)

        if success, case .edit = confirmation.action {
            editDraft = ""
        }

        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }
    }

    private func deepTruncateWarningMessage(_ confirmation: DeepTruncateConfirmation) -> String {
        let count = confirmation.discardMessages
        return confirmation.action == .regenerate
            ? String(localized: "Regenerating this response will discard \(count) later messages.")
            : String(localized: "Editing this message will discard \(count) later messages.")
    }

    private var profileSwitchWarningMessage: String {
        guard let profile = pendingProfileSelection else {
            return String(localized: "Switching profiles starts a separate session so this transcript is not retagged.")
        }

        return String(localized: "Switch to \(profile.displayName) and start a new session. This keeps the current transcript on its original profile.")
    }
}

private struct PastedFile {
    let data: Data
    let filename: String
}

private enum PastedFileError: LocalizedError {
    case unreadableURL
    case unreadableImage
    case unreadablePhoto
    case fileTooLarge(filename: String)

    var errorDescription: String? {
        switch self {
        case .unreadableURL:
            String(localized: "Could not read the pasted file.")
        case .unreadableImage:
            String(localized: "Could not read the pasted image.")
        case .unreadablePhoto:
            String(localized: "Could not read the selected photo.")
        case .fileTooLarge(let filename):
            PendingAttachment.uploadTooLargeMessage(filename: filename)
        }
    }
}

private extension SlashCommandExecutionResult {
    var isSuccessfulSubmission: Bool {
        switch self {
        case .executed, .openedSession:
            true
        case .sendAsMessage, .unsupported, .needsSubArg:
            false
        }
    }
}

/// Mirrors composer state into the persisted draft. Extracted from `ChatView`'s
/// modifier chain: folding these two observers into one modifier keeps the
/// chain within the Swift type-checker's budget.
private struct ChatDraftSyncModifier: ViewModifier {
    let pendingAttachments: [PendingAttachment]
    let composerSettings: ChatDraftSettings
    var voiceNote: ChatDraftVoiceNote? = nil
    let onAttachmentsChange: () -> Void
    let onSettingsChange: (ChatDraftSettings) -> Void
    var onVoiceNoteChange: (ChatDraftVoiceNote?) -> Void = { _ in }

    func body(content: Content) -> some View {
        content
            .onChange(of: voiceNote) { _, note in onVoiceNoteChange(note) }
            .onChange(of: pendingAttachments) { _, _ in
                onAttachmentsChange()
            }
            .onChange(of: composerSettings) { _, newSettings in
                onSettingsChange(newSettings)
            }
    }
}

/// A browser destination and the identities needed if another Talaria app continues the activity.
struct ChatHandoff: Equatable {
    static let activityType = "house.thezoo.talaria.chat"
    private static let sessionKey = "session"
    private static let serverKey = "server"

    private let webpageURL: URL
    private let userInfo: [String: String]

    init?(sessionID: String, server: URL) {
        guard !sessionID.isEmpty,
              var url = URLComponents(url: server.appendingPathComponent("open"), resolvingAgainstBaseURL: false),
              url.scheme == "https" || url.scheme == "http",
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil else { return nil }
        url.queryItems = [URLQueryItem(name: Self.sessionKey, value: sessionID)]
        url.fragment = nil
        guard let webpageURL = url.url else { return nil }
        self.webpageURL = webpageURL
        userInfo = [Self.sessionKey: sessionID, Self.serverKey: server.absoluteString]
    }

    func activity() -> NSUserActivity {
        let activity = NSUserActivity(activityType: Self.activityType)
        activity.webpageURL = webpageURL
        activity.addUserInfoEntries(from: userInfo)
        activity.requiredUserInfoKeys = [Self.sessionKey, Self.serverKey]
        activity.isEligibleForHandoff = true
        return activity
    }

    static func sessionURL(from activity: NSUserActivity) -> URL? {
        guard let sessionID = activity.userInfo?[sessionKey] as? String,
              let serverID = activity.userInfo?[serverKey] as? String else { return nil }
        return TalariaDeepLink.sessionURL(sessionID: sessionID, publisherID: serverID)
    }
}

/// TAL-872: marks this chat as on screen in its window, so its notifications stay silent while that window is active and
/// an event or a sidebar selection for it goes to that window (TAL-2388).
private struct VisibleChatTracking: ViewModifier {
    let chat: SessionNotificationRefresh.VisibleChat?
    let handoff: ChatHandoff?
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.windowSceneID) private var window
    @State private var isShown = false
    @State private var registered: SessionNotificationRefresh.ShownChat?
    @State private var handoffActivity: NSUserActivity?

    func body(content: Content) -> some View {
        content
            .onAppear {
                register(shown: true)
                publishHandoff(handoff)
            }
            // Unregisters here directly: a view being removed gets no later onChange.
            .onDisappear {
                register(shown: false)
                publishHandoff(nil)
            }
            .onChange(of: scenePhase) {
                register(shown: isShown)
                if scenePhase == .active { handoffActivity?.becomeCurrent() }
            }
            .onChange(of: chat) { register(shown: isShown) }
            .onChange(of: handoff) { if isShown { publishHandoff(handoff) } }
            .onChange(of: window) { register(shown: isShown) }
    }

    private func publishHandoff(_ target: ChatHandoff?) {
        // Chat panes can be hosted by UIKit controllers. Tie the activity directly to the visible pane.
        handoffActivity?.invalidate()
        handoffActivity = target?.activity()
        handoffActivity?.becomeCurrent()
    }

    private func register(shown: Bool) {
        isShown = shown
        let next = shown ? chat.map { SessionNotificationRefresh.ShownChat($0, window: window, isActive: scenePhase == .active) } : nil
        guard next != registered else { return }
        SessionNotificationRefresh.updateVisibleChat(from: registered, to: next)
        registered = next
    }
}

/// Keeps an open chat current (TAL-434): it catches up after the app was away and whenever the
/// server announces a change to this chat; a run the chat is already streaming is left alone.
private struct ChatLiveSync: ViewModifier {
    let viewModel: ChatViewModel
    let talk: TalkModeController
    let server: URL
    let sessionID: String?
    let onAPIError: (Error) -> Void
    @Environment(\.modelContext) private var modelContext
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content
            .task(id: [scenePhase == .active ? "active" : "inactive", server.absoluteString, viewModel.selectedProfileName ?? "", sessionID ?? ""]) {
                guard scenePhase == .active, let sessionID, !sessionID.isEmpty else { return }
                await SessionEventsMonitor.run(
                    url: Endpoint.sessionStream(sessionID: sessionID).url(relativeTo: server),
                    client: SessionEventStreamClient(),
                    onChange: { change in
                        await viewModel.handleSessionsChange(change, modelContext: modelContext)
                        reportLastError()
                    },
                    onSpokenTurn: { sessionID, streamID, turnID in
                        talk.receiveSpokenWakeup(sessionID: sessionID, streamID: streamID, turnID: turnID, in: viewModel)
                    },
                    onDecisionReview: { event in
                        // The review's transcript card and open screen reread it.
                        NotificationCenter.default.post(name: .talariaDecisionReviewChanged, object: event)
                        await viewModel.handleDecisionReviewEvent(event, modelContext: modelContext)
                        reportLastError()
                    },
                    onProposal: { event in
                        // The proposal's transcript card rereads it.
                        NotificationCenter.default.post(name: .talariaProposalChanged, object: event)
                    }
                )
            }
            .task(id: scenePhase == .active) {
                guard scenePhase == .active else { return }
                await viewModel.recoverWhenServerReturns(modelContext: modelContext, afterAttempt: reportLastError)
            }
            // TAL-1761: a running subagent has no stream; the server says when to read its detail again. Closing the
            // chat or leaving the app cancels the wait.
            .task(id: scenePhase == .active && viewModel.serverRefreshAfter != nil) {
                guard scenePhase == .active else { return }
                await viewModel.followServerRefresh(modelContext: modelContext)
            }
            .onReceive(NotificationCenter.default.publisher(for: .talariaReturnedToForeground)) { _ in
                Task {
                    await viewModel.syncWithServer(modelContext: modelContext)
                    reportLastError()
                    await viewModel.refreshBackgroundTasks()
                    await viewModel.loadComposerConfiguration()
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .talariaSessionsChanged)) { notification in
                guard let change = notification.userInfo?[SessionsChange.userInfoKey] as? SessionsChange else { return }
                Task {
                    await viewModel.handleSessionsChange(change, modelContext: modelContext)
                    reportLastError()
                }
            }
            .onChange(of: viewModel.queuedSendFailure?.id) {
                if let failure = viewModel.queuedSendFailure {
                    onAPIError(failure.error)
                }
            }
    }

    private func reportLastError() {
        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }
    }
}

/// TAL-1541: a drag of the companion page's divider: the page's share where it started and as it moves, and the chat's
/// width, which holds until the finger lifts.
private struct CompanionPageDrag {
    let startShare: CGFloat
    let chatWidth: CGFloat
    var share: CGFloat = 0
}

/// TAL-1540: a companion page sliding with the sidebar column.
private struct SlidingCompanionPage: Equatable {
    let id = UUID()
    let width: CGFloat
    /// The page comes back as the column closes, rather than leaving as it opens.
    let returns: Bool
}

/// Clips the pane's side edges, where a wider destination layout overflows under the sliding column, while content
/// still scrolls beneath the bars.
struct PaneEdgeClip: Shape {
    func path(in rect: CGRect) -> Path {
        Path(CGRect(x: rect.minX, y: rect.minY - rect.height, width: rect.width, height: rect.height * 3))
    }
}

/// The chat view's state its layout depends on, as a value: `onGeometryChange` measures in a `@Sendable` closure, which
/// cannot read the view's main-actor state.
private struct ChatLayoutInputs: Sendable {
    let holdsForegroundLayout: Bool
    let lastActiveLayoutSize: CGSize
    let divisionGeometry: DivisionRegionGeometry?
    let divisionFramesForTesting: [CGRect]?
    let layoutDirection: LayoutDirection
    let keyboardIsVisible: Bool
    let ignoresVerticalDivisions: Bool

    /// The live pane size, or `width` in place of its width while the split moves toward it.
    func size(in geometry: GeometryProxy, width: CGFloat? = nil) -> CGSize {
        if (holdsForegroundLayout || geometry.size.width <= 0 || geometry.size.height <= 0),
           lastActiveLayoutSize.width > 0, lastActiveLayoutSize.height > 0 {
            return lastActiveLayoutSize
        }
        var size = geometry.size
        if let width { size.width = width }
        return size
    }

    /// Chat frames in the live pane; a split width starts them at the pane's live leading edge.
    func frames(in geometry: GeometryProxy, width: CGFloat? = nil) -> DivisionRegionLayout.ChatFrames {
        var divisions: [CGRect]
        if let divisionGeometry {
            divisions = divisionGeometry.localDivisions(in: geometry)
        } else {
            divisions = DivisionRegionGeometry(geometry, divisions: divisionFramesForTesting).localDivisions(in: geometry)
        }
        if ignoresVerticalDivisions { divisions.removeAll { $0.height > $0.width } }
        let bounds = CGRect(origin: .zero, size: size(in: geometry))
        guard let width else {
            return DivisionRegionLayout.chatFrames(in: bounds, divisions: divisions,
                layoutDirection: layoutDirection, keyboardIsVisible: keyboardIsVisible)
        }
        // A split width already excludes the vertical division, even while the native origin is moving.
        let pane = CGRect(origin: .zero, size: CGSize(width: width, height: bounds.height))
        return DivisionRegionLayout.chatFrames(in: pane, divisions: divisions.filter { $0.height <= $0.width },
            layoutDirection: layoutDirection, keyboardIsVisible: keyboardIsVisible)
    }
}

/// The native split owns companion pages and physical fold regions. It has no divider of its own: a companion page sets
/// its share with `splitArrangementLayoutRatio` and draws its own (TAL-1541), and two chats on an undivided display use
/// this style's resizable widths instead.
@available(iOS 27.1, *)
private struct ResizableChatArrangementStyle: ArrangementViewStyle {
    let isChatSplit: Bool
    let keepsFoldRegions: Bool
    @Binding var fraction: CGFloat

    func makeBody(configuration: Configuration) -> some View {
        if isChatSplit, !keepsFoldRegions {
            GeometryReader { geometry in
                let available = max(1, geometry.size.width - 12)
                let share = RegularSplitLayout.clampedSplitShare(fraction, width: available)
                HStack(spacing: 0) {
                    configuration.primary.frame(width: available * share)
                    Rectangle()
                        .fill(Color.secondary.opacity(0.3))
                        .frame(width: 4, height: 36)
                        .frame(width: 12, height: geometry.size.height)
                        .contentShape(Rectangle().inset(by: -16))
                        .zIndex(1)
                        .gesture(DragGesture(minimumDistance: 0, coordinateSpace: .named("chat-split"))
                            .onChanged { value in
                                fraction = RegularSplitLayout.clampedSplitShare((value.location.x - 6) / available, width: available)
                            })
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("Chat split")
                        .accessibilityIdentifier("chat-split-divider")
                        .accessibilityValue(Double(share).formatted(.percent.precision(.fractionLength(0))))
                        .accessibilityAdjustableAction { direction in
                            switch direction {
                            case .increment: fraction = RegularSplitLayout.clampedSplitShare(share + 0.1, width: available)
                            case .decrement: fraction = RegularSplitLayout.clampedSplitShare(share - 0.1, width: available)
                            @unknown default: break
                            }
                        }
                    configuration.secondary.frame(width: available * (1 - share))
                }
                .coordinateSpace(name: "chat-split")
            }
        } else {
            ArrangementView(configuration).arrangementViewStyle(.split.axes(.horizontal))
        }
    }
}

/// Extends the existing ToolbarAction identity/priority with its one rendered control.
private struct ChatActionButton: Identifiable {
    let action: ToolbarAction
    let content: AnyView
    var badgeCount: Int? = nil
    var accessibilityIdentifier: String? = nil
    var id: String { String(describing: action) }
}

private extension View {
    func toolResultActions(of chat: ChatView) -> some View {
        modifier(ChatView.ToolResultActions(chat: chat))
    }
}
