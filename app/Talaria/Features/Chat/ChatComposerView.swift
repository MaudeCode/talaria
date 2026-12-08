import SwiftUI
import UIKit
import PhotosUI
import TalariaKit
import UniformTypeIdentifiers


struct MessageComposerView: View {
#if DEBUG
    @Environment(\.chatBodyEvaluation) private var recordBodyEvaluation
#endif
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.sidebarChatDropDelegate) private var sidebarChatDropDelegate
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.tabletopComposerHeight) private var tabletopHeight
    @AppStorage(HeaderLogoColor.storageKey) private var headerLogoColorHex = HeaderLogoColor.defaultHex
    @AppStorage(PrimaryActionTintSettings.isEnabledKey) private var tintsPrimaryActions = false
    @AppStorage(AppHaptics.isEnabledKey) private var isHapticsEnabled = true
    @ScaledMetric(relativeTo: .footnote) private var actionIconSize: CGFloat = 13
    @ScaledMetric(relativeTo: .footnote) private var actionButtonSize: CGFloat = 30
    @ScaledMetric(relativeTo: .title3) private var plusIconSize: CGFloat = 24
    @ScaledMetric(relativeTo: .title3) private var plusButtonSize: CGFloat = 28

    /// The owner's draft, only read here. The owner passes its plain `$state`: SwiftUI re-runs the owner of a get/set
    /// binding on every write, and a keystroke must not re-run the whole chat (TAL-852). Edits go to `onDraftEdit`.
    @Binding var draft: String
    /// Bumped by every write to the draft, so the text view can ignore an update a newer write superseded (TAL-159).
    /// A binding for the same reason as `draft`: only this view reads it.
    @Binding var draftWriteRevision: Int
    /// Every edit made here (typing, completions, dictation, drops), for the owner to apply and persist.
    let onDraftEdit: (String, SettingsModelPickerViewModel?) -> Void
    @Binding var clarificationPanelHeight: CGFloat
    let availableHeight: CGFloat
    /// What the chat stacks above the composer in the same pane, such as the run status chip.
    let heightAboveComposer: CGFloat
    @Binding var isFocused: Bool
    /// The chat's compact-chrome decision with no draft; this view adds its own draft, which the chat never reads.
    let isChromeCompactWithoutDraft: Bool
    /// The chat this composer writes in: it reads the chat's state and calls the chat itself (TAL-2955).
    let viewModel: ChatViewModel
    /// A draft restore or a staging batch the chat runs counts as an upload in progress: until it finishes, the
    /// composer does not yet hold the attachments the user expects this message to carry.
    let isRestoringAttachments: Bool
    let gitViewModel: GitWorkspaceAvailabilityViewModel
    /// Server base URL for the workspace-registry manager; nil hides the
    /// Manage affordance in the workspace picker.
    let workspaceManagementServer: URL?
    /// When true, dictation auto-starts once this composer appears with the app active —
    /// the "New Chat with Voice" App Intent (#338). Defaults to false for normal composers.
    let autoStartsVoiceInput: Bool
    /// The behavior override for a send during a reply; nil uses the stored setting.
    let onSend: (StreamingSendBehavior?) -> Void
    let onSendAs: (String) -> Void
    let onSendVoiceNote: (Data, String) -> Void
    let onCancel: () -> Void
    let onModelPickerPresentationChange: (Bool) -> Void
    let onSelectProfile: (ProfileSummary) -> Void
    let onPhotoItemSelected: (PhotosPickerItem) -> Void
    let onFileURLsSelected: ([URL]) -> Void
    let onPasteFileProviders: ([NSItemProvider]) -> Void
    let onPasteFileURLs: ([URL]) -> Void
    let onPasteImageProviders: ([NSItemProvider]) -> Void
    let onPasteImages: ([UIImage]) -> Void
    /// Dropped images and files, in the drop's order (TAL-1461).
    let onDropAttachmentProviders: ([NSItemProvider]) -> Void
    let onRemoveAttachment: (UUID) -> Void
    let onPreviewAttachment: (PendingAttachment) -> Void
    let onSelectGitBranch: (GitCheckoutTarget) -> Void
    let onCreateGitBranch: (GitCheckoutTarget) -> Void
    let onExpandedPresentationRequirementChange: (Bool) -> Void
    /// The chat's editor handle, which outlives this view across a layout replacement (TAL-2565).
    let caret: ComposerCaret

    /// Talk mode while this chat shows it as the strip (TAL-1474); the strip takes the card's place.
    var talkStrip: TalkModeController? = nil
    /// Starts Talk mode from the Talk button; nil offers no Talk button.
    var onStartTalk: (() -> Void)? = nil

    var onSubmitClarification: (String) -> Void = { _ in }
    /// TAL-2021: an expanded approval takes the question slot after a question and ahead of a connection operation.
    var approval: ApprovalRequestContent? = nil
    var executionModes: [ExecutionModeOption] = []
    var selectedExecutionMode: ExecutionMode = .normal
    var onSelectExecutionMode: (ExecutionMode) -> Void = { _ in }
    /// While creation is starting or failed, session-dependent controls stay disabled (TAL-636).
    var sessionStart: ComposerSessionStart? = nil

    private var clarificationPrompt: ClarificationPromptState? { viewModel.pendingActionCoordinator.clarificationPrompt }
    private var isSending: Bool {
        clarificationPrompt != nil ? viewModel.pendingActionCoordinator.isRespondingToClarification : viewModel.isSubmittingMessage
    }
    // An open question takes the composer: the run's state and messages give way to its own.
    private var isCompressingSession: Bool { clarificationPrompt == nil && viewModel.isCompressingSession }
    private var isWaitingForStream: Bool { clarificationPrompt == nil && viewModel.activeStreamID != nil }
    private var isCancellingStream: Bool { clarificationPrompt == nil && viewModel.isCancellingStream }
    private var isUploadingAttachment: Bool {
        clarificationPrompt == nil && (viewModel.attachmentCoordinator.isUploadingAttachment || isRestoringAttachments)
    }
    private var errorMessage: String? { clarificationPrompt == nil ? viewModel.sendErrorMessage : nil }
    private var warningMessage: String? { clarificationPrompt == nil ? viewModel.streamWarningMessage : nil }
    private var configurationErrorMessage: String? { clarificationPrompt == nil ? viewModel.composerConfigurationErrorMessage : nil }
    private var ownerModelChangeMessage: String? { clarificationPrompt == nil ? viewModel.ownerModelChangeMessage : nil }
    private var uploadAttachmentErrorMessage: String? {
        clarificationPrompt == nil ? viewModel.attachmentCoordinator.uploadAttachmentErrorMessage : nil
    }

    private var isAnsweringClarification: Bool { clarificationPrompt != nil }

    @State private var textFieldHeight: CGFloat = 0
    /// Everything the composer shows besides its open question panel, as laid out; until measured, the answer field's
    /// usual height and the handle (TAL-1052).
    @State private var questionPanelChromeHeight: CGFloat = 174
    @State private var twoRowComposerHeight: CGFloat = 0
    @State private var twoRowInputHeight: CGFloat = 0
    @GestureState private var clarificationResizeTranslation: CGFloat = 0
    @State private var textInputHeight = ComposerCardSizing.defaultOneLineInputHeight
    @State private var textLineHeight = ComposerCardSizing.defaultOneLineInputHeight
    @State private var noticeMessage: String?
    /// The status the user closed; it stays hidden until the composer shows a different one.
    @State private var dismissedStatusText: String?
    @State private var showsAllModelsSheet = false
    @State private var showsWorkspaceSheet = false
    @State private var showsToolsetsSheet = false
    @State private var optimisticWorkspacePath: String?
    @State private var modelPreferences: SettingsModelPickerViewModel?
    @State private var recentModelKeys = ModelRecentsStore.shared.recentKeys
    @State private var keyboardIsVisible = false
    @State private var shouldRestoreFocusAfterPresentation = false
    @State private var deferredUploadFocusPhase: DeferredUploadFocusPhase = .none
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var showPhotoPicker = false
    @State private var showCameraPicker = false
    @State private var showFileImporter = false
    @State private var voiceNoteRecorder = ComposerVoiceNoteRecorder()
    @State private var voiceNoteCancelArmed = false
    @State private var didAutoStartVoiceInput = false
    @State private var isDropTargeted = false
    @AppStorage(ComposerSTTProviderPreference.storageKey) private var sttProviderPreferenceRawValue = ComposerSTTProviderPreference.defaultValue.rawValue
    @AppStorage(ComposerSendKey.storageKey) private var sendKeyRawValue = ComposerSendKey.defaultValue.rawValue
    @AppStorage(StreamingSendBehavior.storageKey) private var streamingSendBehaviorRawValue = StreamingSendBehavior.steer.rawValue
    @AppStorage(SectionVisibilitySettings.chatGitKey) private var showsGitControls = true
    @AppStorage(ComposerVisibilitySettings.workspaceKey) private var showsWorkspaceControl = true
    @AppStorage(ComposerVisibilitySettings.profileKey) private var showsProfileControl = true
    @AppStorage(ComposerVisibilitySettings.gitBranchKey) private var showsGitBranchControl = true
    @AppStorage(ComposerVisibilitySettings.contextUsageKey) private var showsContextUsageControl = true
    @AppStorage(ComposerVisibilitySettings.talkModeKey) private var showsTalkModeControl = true
    @AppStorage(ComposerVisibilitySettings.controlStripKey) private var isControlStripExpanded = true

    private enum DeferredUploadFocusPhase: Equatable {
        case none
        case waitingForUploadStart(afterGeneration: Int)
        case waitingForUploadsToFinish
    }

    private var showsSlashAutocomplete: Bool {
        // An owner chat sends slash text to its owner as typed (TAL-1043), so it offers no local commands.
        guard !isAnsweringClarification, viewModel.ownerAttachment == nil else { return false }
        let query = draftMessage.drop(while: { $0.isWhitespace })
        guard query.hasPrefix("/") else { return false }

        let parsed = ParsedSlashQuery(query: draftMessage, catalog: viewModel.agentCommands)
        if let command = parsed.command,
           command.subArgs == .none,
           hasWhitespaceAfterSlashCommand(parsed.commandName, in: String(query)) {
            return false
        }

        if SlashSkillFormatter.skill(named: parsed.commandName, in: viewModel.skillSlashSuggestions) != nil,
           hasWhitespaceAfterSlashCommand(parsed.commandName, in: String(query)) {
            return false
        }

        if AgentSlashCommandSuggestion.command(named: parsed.commandName, in: viewModel.agentCommands) != nil,
           hasWhitespaceAfterSlashCommand(parsed.commandName, in: String(query)) {
            return false
        }

        if parsed.commandName.lowercased() == "skills",
           SlashSkillFormatter.invocation(from: parsed.argQuery, suggestions: viewModel.skillSlashSuggestions) != nil {
            return false
        }

        if parsed.command?.subArgs == .goalActions,
           parsed.isSubArgMode,
           !parsed.argQuery.isEmpty,
           !SlashCommandCatalog.goalActions.contains(where: {
               $0.hasPrefix(parsed.argQuery.lowercased())
           }) {
            return false
        }

        return true
    }

    private func hasWhitespaceAfterSlashCommand(_ commandName: String, in query: String) -> Bool {
        let prefix = "/\(commandName)"
        guard query.lowercased().hasPrefix(prefix.lowercased()) else { return false }
        let afterCommand = query.dropFirst(prefix.count)
        return afterCommand.first?.isWhitespace == true
    }

    private var parsedSlashQuery: ParsedSlashQuery {
        ParsedSlashQuery(query: draftMessage, catalog: viewModel.agentCommands)
    }

    private var slashAutocompleteLoadKey: String {
        guard showsSlashAutocomplete,
              let command = parsedSlashQuery.command
        else {
            return showsSlashAutocomplete ? "skills" : ""
        }

        guard parsedSlashQuery.isSubArgMode else {
            return "skills"
        }

        switch command.subArgs {
        case .workspaces:
            return "workspace:\(parsedSlashQuery.argQuery)"
        case .personalities:
            return "personalities"
        case .skills:
            return "skills"
        case .models, .reasoningLevels, .goalActions, .none:
            return ""
        }
    }

    private var draftMessage: String {
        get { draft }
        nonmutating set { onDraftEdit(newValue, modelPreferences) }
    }

    private var draftBinding: Binding<String> {
        Binding(get: { draft }, set: { draftMessage = $0 })
    }

    var body: some View {
#if DEBUG
        let _ = recordBodyEvaluation?("composer")
#endif
        AdaptiveGlassContainer(spacing: 6) {
            VStack(spacing: 6) {
                if voiceNoteRecorder.isRecording {
                    ComposerVoiceRecordingBar(
                        elapsed: voiceNoteRecorder.elapsed,
                        isCancelArmed: voiceNoteCancelArmed,
                        onStop: { finishVoiceNote(translationHeight: 0) },
                        onCancel: cancelVoiceNote
                    )
                    .padding(.horizontal, 16)
                } else if let voiceNoteStatus {
                    ComposerVoiceStatusView(status: voiceNoteStatus)
                } else if let voiceStatus {
                    ComposerVoiceStatusView(status: voiceStatus)
                } else if let composerStatus = visibleComposerStatus {
                    // Every composer status is a dismissible notice chip: two lines, the rest on a tap.
                    NoticeChip(text: composerStatus.text, level: composerStatus.level, expandsOnTap: true) {
                        if let onDismiss = composerStatus.onDismiss { onDismiss() } else { dismissedStatusText = composerStatus.text }
                    }
                    .id(composerStatus.text)
                    .padding(.horizontal, 16)
                }

                Group {
                    if showsSlashAutocomplete {
                        SlashCommandAutocompleteView(
                            query: draftMessage,
                            selectedModelID: viewModel.selectedModelID,
                            modelGroups: viewModel.modelCatalogGroups,
                            workspaceRoots: viewModel.workspaceRoots,
                            workspaceSuggestions: viewModel.workspaceSuggestions,
                            personalitySuggestions: viewModel.personalitySuggestions,
                            skillSuggestions: viewModel.skillSlashSuggestions,
                            agentCommands: viewModel.agentCommands,
                            selectedReasoningEffort: viewModel.selectedReasoningEffort,
                            onSelectCommand: { command in
                                draftMessage = "/\(command.name) "
                            },
                            onSelectSkillCommand: { skill in
                                draftMessage = "/\(skill.slashName) "
                            },
                            onSelectAgentCommand: { command in
                                draftMessage = "/\(command.name) "
                            },
                            onSelectSkillSubArg: { skill in
                                draftMessage = "/skills \(skill.slashName) "
                            },
                            onSelectSubArg: { subArg in
                                let parsed = ParsedSlashQuery(query: draftMessage, catalog: viewModel.agentCommands)
                                draftMessage = "/\(parsed.commandName) \(subArg)"
                            },
                            onDismiss: {
                                draftMessage = ""
                            }
                        )
                        .padding(.horizontal)
                        .transition(ChatMotion.bottomOverlayTransition(reduceMotion: reduceMotion))
                    }
                }
                .animation(ChatMotion.quickState(reduceMotion: reduceMotion), value: showsSlashAutocomplete)

                // The control strip hangs from the card's bottom edge (Web's `.composer-strip`); the
                // card's outline runs across its top.
                VStack(spacing: 0) {
                    // Pending photos hang from the card's top edge, the mirror of the control strip (TAL-634);
                    // inset the same way so the strip's sides meet the card where its corners end.
                    if !isAnsweringClarification && !pendingPhotos.isEmpty {
                        ComposerAttachmentStripView(
                            photos: pendingPhotos,
                            onRemove: onRemoveAttachment,
                            onPreview: onPreviewAttachment
                        )
                        .padding(.horizontal, composerCornerRadius)
                        .transition(ChatMotion.bottomOverlayTransition(reduceMotion: reduceMotion))
                    }

                    composerChrome
                    .adaptiveGlass(
                        .regular,
                        isInteractive: true,
                        fallbackMaterial: .ultraThinMaterial,
                        in: RoundedRectangle(cornerRadius: composerCornerRadius, style: .continuous)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: composerCornerRadius, style: .continuous))
                    // Web's card: a low-contrast outline all round, a soft shadow in light mode only. An acceptable
                    // drop hovering over the composer draws the outline in the accent colour (TAL-1461).
                    .overlay {
                        RoundedRectangle(cornerRadius: composerCornerRadius, style: .continuous)
                            .strokeBorder(
                                isDropTargeted ? Color.accentColor : ComposerControlStrip.borderColor(for: colorScheme),
                                lineWidth: isDropTargeted ? 2 : 1
                            )
                    }
                    .shadow(color: Color.black.opacity(colorScheme == .dark ? 0 : 0.14), radius: 12, y: 8)
                    .zIndex(1)

                    // Inset by the card's corner radius, so the strip's sides drop straight from where the
                    // card's rounded corners end instead of meeting them mid-curve.
                    controlStrip
                        .padding(.horizontal, composerCornerRadius)
                }
                .onDrop(
                    of: ComposerDropItem.types,
                    delegate: ComposerDropDelegate(accepted: droppableItems, isTargeted: $isDropTargeted, perform: acceptDrop,
                                                   sidebarChat: sidebarChatDropDelegate)
                )
                .padding(.horizontal)
                .padding(.bottom, showsStripUnderCard ? 4 : 0)
                .animation(ChatMotion.composerChrome(reduceMotion: reduceMotion), value: usesSingleLineShell)
                .animation(ChatMotion.composerChrome(reduceMotion: reduceMotion), value: showsStripUnderCard)
                .animation(ChatMotion.composerChrome(reduceMotion: reduceMotion), value: pendingPhotos.isEmpty)
            }
        }
        .backgroundPreferenceValue(ComposerTextInputView.FramePreference.self) { inputBounds in
            GeometryReader { proxy in
                let inputHeight = inputBounds.map { proxy[$0].height }
                Color.clear
                    .onAppear {
                        recordTwoRowComposerHeight(proxy.size.height, inputHeight: inputHeight)
                    }
                    .onChange(of: proxy.size.height) { _, newHeight in
                        recordTwoRowComposerHeight(newHeight, inputHeight: inputHeight)
                    }
                    .onChange(of: inputHeight) { _, newHeight in
                        recordTwoRowComposerHeight(proxy.size.height, inputHeight: newHeight)
                    }
            }
        }
        .backgroundPreferenceValue(QuestionPanelFrame.Bounds.self) { panel in
            GeometryReader { proxy in
                // Both heights come from one layout pass, so the panel's own height never feeds back into its budget.
                let chrome = panel.map { proxy.size.height - proxy[$0].height }
                Color.clear.onChange(of: chrome, initial: true) { _, chrome in
                    // A sub-point wobble would resize the panel and measure it again, forever.
                    guard let chrome, chrome > 0, abs(chrome - questionPanelChromeHeight) >= 0.5 else { return }
                    questionPanelChromeHeight = chrome
                }
            }
        }
        .task(id: viewModel.selectedProfileName) {
            let preferences = SettingsModelPickerViewModel(client: viewModel.client, favorites: .shared, live: true)
            modelPreferences = preferences
            await preferences.load()
        }
        .task(id: slashAutocompleteLoadKey) {
            await loadSlashAutocompleteSubArgsIfNeeded()
        }
        .task {
            // Cold path: the composer appears already active (the usual case for the
            // "New Chat with Voice" intent once its session is created) — start here.
            // A composer rebuilt after the app came back also picks up a clip kept while it was away (TAL-970).
            if scenePhase == .active { viewModel.voiceInput.resumeAfterInactiveScene() }
            autoStartVoiceInputIfNeeded()
        }
        .onAppear {
            onExpandedPresentationRequirementChange(requiresExpandedPresentation)
        }
        .onChange(of: viewModel.voiceInput.dictatedDraft) {
            // Dictation can outlive the composer that started it (TAL-1477), and never overwrites an edit (TAL-2018).
            if let dictated = viewModel.voiceInput.dictatedText(over: draftMessage) { draftMessage = dictated }
        }
        .onChange(of: draft) { _, draft in viewModel.voiceInput.draftDidChange(to: draft) }
        // A closed status shows again once the composer has shown anything else.
        .onChange(of: composerStatusText, resetDismissedStatus)
        .onChange(of: requiresExpandedPresentation) { _, isRequired in
            onExpandedPresentationRequirementChange(isRequired)
        }
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase != .active {
                // TAL-970: keep the clip and recognized text; the clip transcribes once the app is active again.
                viewModel.voiceInput.suspendForInactiveScene()
                // Backgrounding stops the recorder's run-loop ticker, so cancel
                // the in-flight recording rather than leave it silently stalled.
                cancelVoiceNote()
            } else {
                viewModel.voiceInput.resumeAfterInactiveScene()
                // An intent that opened this composer may have foregrounded the app
                // a beat after it appeared; auto-start once we're active (#338).
                autoStartVoiceInputIfNeeded()
            }
        }
        .onChange(of: voiceNoteRecorder.elapsed) { _, elapsed in
            // Enforce the max-duration cap: auto-stop and send (not cancel) once
            // the clip hits the limit, mirroring a finger release.
            if voiceNoteRecorder.isRecording, elapsed >= ComposerVoiceNoteRecorder.maximumDuration {
                finishVoiceNote(translationHeight: 0)
            }
        }
        .onChange(of: (viewModel.modelSwitchConfirmation != nil), initial: true) {
            if (viewModel.modelSwitchConfirmation != nil) { showsAllModelsSheet = false }
        }
        .sheet(isPresented: $showsAllModelsSheet, onDismiss: {
            modelPreferences?.searchText = ""
            modelPreferences?.providerID = ""
            modelPreferences?.favoritesOnly = false
            modelPreferences?.showHidden = false
            restoreFocusAfterPresentationIfNeeded()
            onModelPickerPresentationChange(false)
        }) {
            do {
                ComposerModelPickerSheet(
                    client: viewModel.client, catalog: modelPreferences,
                    selectedModelID: viewModel.selectedModelID, selectedModelProviderID: viewModel.selectedModelProviderID,
                    selectedModelOptionID: viewModel.selectedModelOptionID, recentModelKeys: recentModelKeys,
                    onSelect: { selectModel($0) }, keepsSelectionOpen: true,
                    showsReasoningControl: viewModel.showsReasoningEffortControl,
                    selectedReasoningEffort: viewModel.selectedReasoningEffort, supportedReasoningEfforts: viewModel.supportedReasoningEfforts,
                    isOwnerChat: viewModel.ownerAttachment != nil, ownerReasoning: viewModel.ownerAttachment?.reasoningControl,
                    isResettingReasoning: viewModel.isResettingOwnerReasoning,
                    isEffortDisabled: isModelAndWorkspaceControlDisabled,
                    isSelectionDisabled: viewModel.isUpdatingComposerConfiguration, errorMessage: configurationErrorMessage,
                    onSelectReasoningEffort: selectReasoningEffort,
                    onSelectModelAndEffort: { selectModel($0, effort: $1) }
                )
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
                .task { await viewModel.refreshModelCatalogForPickerOpen() }
            }
        }
        .sheet(isPresented: $showsWorkspaceSheet, onDismiss: restoreFocusAfterPresentationIfNeeded) {
            ComposerWorkspacePickerSheet(
                workspaceRoots: viewModel.workspaceRoots,
                selectedWorkspacePath: displayedWorkspacePath,
                suggestions: viewModel.workspaceSuggestions,
                managementServer: isReadOnly ? nil : workspaceManagementServer,
                onLoadSuggestions: { await viewModel.loadWorkspaceSuggestions(prefix: $0) },
                onSelect: { path in
                    optimisticWorkspacePath = path
                    showsWorkspaceSheet = false
                    await selectWorkspace(path)
                },
                onRegistryChanged: { await viewModel.refreshWorkspaceRoots() }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showsToolsetsSheet, onDismiss: restoreFocusAfterPresentationIfNeeded) {
            ComposerToolsetsSheet(loadCatalog: { try await viewModel.loadToolsetsCatalog(query: $0) }, errorMessage: configurationErrorMessage) { names in
                await viewModel.saveSessionToolsets(names)
                return viewModel.sessionToolsets ?? SessionToolsets(names: nil)
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        // The pickers hang off the composer root, not the `+` button: opening one expands the
        // one-line composer, which replaces the `+` button mid-presentation and dropped the
        // picked photo with it (TAL-633).
        .photosPicker(isPresented: $showPhotoPicker, selection: $selectedPhotoItems, matching: .images)
        .onChange(of: selectedPhotoItems) {
            let items = selectedPhotoItems
            guard !items.isEmpty else { return }
            deferFocusRestoreUntilUploadCompletes()
            selectedPhotoItems.removeAll()
            for item in items {
                onPhotoItemSelected(item)
            }
        }
        .fullScreenCover(isPresented: $showCameraPicker) {
            CameraPickerView { image in
                deferFocusRestoreUntilUploadCompletes()
                onPasteImages([image])
            }
            .ignoresSafeArea()
        }
        .onChange(of: showCameraPicker) { _, isPresented in
            if !isPresented {
                restoreFocusAfterPresentationDismissalSettles()
            }
        }
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            switch result {
            case let .success(urls):
                if !urls.isEmpty {
                    deferFocusRestoreUntilUploadCompletes()
                }
                onFileURLsSelected(urls)
            case let .failure(error):
                if isFileImporterCancellation(error) {
                    restoreFocusAfterPresentationDismissalSettles()
                    return
                }

                shouldRestoreFocusAfterPresentation = false
                deferredUploadFocusPhase = .none
                noticeMessage = error.localizedDescription
            }
        }
        .messageAlert("Composer Option", message: $noticeMessage)
        .onChange(of: viewModel.selectedWorkspacePath) { _, newValue in
            if optimisticWorkspacePath == newValue {
                optimisticWorkspacePath = nil
            }
        }
        .onChange(of: viewModel.isUpdatingComposerConfiguration) { _, isUpdating in
            if !isUpdating {
                optimisticWorkspacePath = nil
            }
        }
        .onChange(of: configurationErrorMessage) { _, newValue in
            if newValue != nil {
                optimisticWorkspacePath = nil
            }
        }
        .onChange(of: showPhotoPicker) { _, isPresented in
            if !isPresented, selectedPhotoItems.isEmpty {
                restoreFocusAfterPresentationDismissalSettles()
            }
        }
        .onChange(of: showFileImporter) { _, isPresented in
            if !isPresented {
                restoreFocusAfterPresentationDismissalSettles()
            }
        }
        .onChange(of: viewModel.attachmentCoordinator.uploadStartGeneration) { _, newGeneration in
            handleDeferredUploadStart(newGeneration)
        }
        .onChange(of: viewModel.attachmentCoordinator.uploadInFlightCount) { _, newCount in
            handleDeferredUploadCountChange(newCount)
        }
        .onChange(of: uploadAttachmentErrorMessage) { _, newValue in
            if newValue != nil {
                deferredUploadFocusPhase = .none
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            keyboardIsVisible = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            keyboardIsVisible = false
        }
        .onDisappear {
            cancelVoiceNote()
            onExpandedPresentationRequirementChange(false)
        }
        .padding(.bottom, keyboardIsVisible ? 10 : 0)
    }

    @ViewBuilder
    private var composerChrome: some View {
        VStack(spacing: 0) {
            if let clarificationPrompt {
                clarificationResizeHandle
                ClarificationRequestContent(
                    prompt: clarificationPrompt,
                    isResponding: isSending || isReadOnly,
                    errorMessage: viewModel.pendingActionCoordinator.clarificationErrorMessage,
                    onSubmit: onSubmitClarification,
                    selectedChoices: viewModel.pendingActionCoordinator.clarificationSelectedChoices,
                    onToggleChoice: { viewModel.pendingActionCoordinator.toggleClarificationChoice($0, promptID: clarificationPrompt.id) },
                    onSelectQuestion: { viewModel.pendingActionCoordinator.selectClarificationStep($0, promptID: clarificationPrompt.id) }
                )
                .modifier(questionPanelFrame)
                .id(clarificationPrompt.id)
                Divider()
                    .padding(.horizontal, 16)
            } else if let approval {
                clarificationResizeHandle
                    .overlay(alignment: .trailing) { approval.collapseButton.padding(.trailing, 8) }
                approval
                    .modifier(questionPanelFrame)
                    .id(approval.prompt.id)
                Divider()
                    .padding(.horizontal, 16)
            } else if let operation = viewModel.pendingActionCoordinator.connectionOperation {
                clarificationResizeHandle
                // Keyed by the operation, so a replacement starts with no typed credentials.
                ConnectionOperationContent(
                    operation: operation,
                    runningTargets: viewModel.pendingActionCoordinator.connectionRunningTargets,
                    errorMessage: viewModel.pendingActionCoordinator.connectionErrorMessage,
                    onMove: { move, env in
                        Task { await viewModel.pendingActionCoordinator.respondToConnectionOperation(move, env: env, opID: operation.opId) }
                    },
                    onDismiss: { viewModel.pendingActionCoordinator.dismissConnectionOperation(opID: operation.opId) }
                )
                .modifier(questionPanelFrame)
                .id(operation.opId)
                Divider()
                    .padding(.horizontal, 16)
            }

            if let talkStrip {
                TalkModeStrip(talk: talkStrip, accentHex: headerLogoColorHex)
                    .transition(.opacity.combined(with: .scale(scale: 0.98)))
            } else {
                composerSurface
                    .transition(.opacity.combined(with: .scale(scale: 0.98)))
            }
        }
        .animation(reduceMotion ? .easeInOut(duration: 0.15) : .easeInOut(duration: 0.22), value: talkStrip == nil)
    }

    private var maximumClarificationHeight: CGFloat {
        // Leave the resize handle, answer field, send controls, the strip under the card and the chips above it on
        // screen: a short pane, as on the Duo's outer display in landscape, otherwise pushed the composer past the
        // bottom safe area (TAL-1052).
        guard availableHeight > 0 else { return 420 }
        let room = availableHeight - heightAboveComposer - questionPanelChromeHeight - (keyboardIsVisible ? 10 : 0)
        return max(Self.minimumQuestionPanelHeight, room)
    }

    /// Room for one answer at the largest text size, which scrolls to the rest. A pane too short for it and the
    /// composer's controls lets the composer run past it rather than hide the question.
    private static let minimumQuestionPanelHeight: CGFloat = 120

    private var questionPanelFrame: QuestionPanelFrame {
        QuestionPanelFrame(height: displayedClarificationHeight)
    }

    private func clampedClarificationHeight(_ height: CGFloat) -> CGFloat {
        min(max(min(140, maximumClarificationHeight), height), maximumClarificationHeight)
    }

    private var displayedClarificationHeight: CGFloat {
        clampedClarificationHeight(clampedClarificationHeight(clarificationPanelHeight) - clarificationResizeTranslation)
    }

    private var clarificationResizeHandle: some View {
        Capsule()
            .fill(.secondary.opacity(0.5))
            .frame(width: 36, height: 5)
            .frame(maxWidth: .infinity)
            .frame(height: 44)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 4, coordinateSpace: .global)
                    .onChanged { _ in
                        // Reading a larger question takes the keyboard's space.
                        if isFocused { isFocused = false }
                    }
                    .updating($clarificationResizeTranslation) { value, translation, _ in
                        translation = value.translation.height
                    }
                    .onEnded { value in
                        clarificationPanelHeight = clampedClarificationHeight(
                            clampedClarificationHeight(clarificationPanelHeight) - value.translation.height
                        )
                    }
            )
            .accessibilityLabel(clarificationPrompt == nil && approval == nil ? "Resize connection area" : "Resize question area")
            .accessibilityValue("\(Int(displayedClarificationHeight / max(1, maximumClarificationHeight) * 100))%")
            .accessibilityHint(clarificationPrompt == nil && approval == nil ? "Swipe up or down to resize the connection area." : "Swipe up or down to resize the question area.")
            .accessibilityAdjustableAction(adjustClarificationHeight)
    }

    // A method, not a closure in the handle's modifier chain, where the type checker re-checked it hundreds of times
    // (TAL-2470).
    private func adjustClarificationHeight(_ direction: AccessibilityAdjustmentDirection) {
        switch direction {
        case .increment:
            clarificationPanelHeight = clampedClarificationHeight(displayedClarificationHeight + 60)
        case .decrement:
            clarificationPanelHeight = clampedClarificationHeight(displayedClarificationHeight - 60)
        @unknown default:
            break
        }
    }

    @ViewBuilder
    private var composerSurface: some View {
        if usesSingleLineShell {
            HStack(spacing: 10) {
                leadingComposerControls

                Button {
                    requestTextViewFocusIfPossible()
                } label: {
                    Text("Ask anything... /commands")
                        .font(AppFont.body())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canFocusTextView)
                .accessibilityLabel("Message")

                trailingComposerControls
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
        } else {
            VStack(spacing: 0) {
                // Files sit in the card above the text as links, like T3 Code's (TAL-634). Past three
                // they scroll, so a long list never pushes the composer off screen.
                if !isAnsweringClarification && !pendingFiles.isEmpty {
                    ScrollView(.vertical) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(pendingFiles) { file in
                                ComposerFileLinkView(
                                    attachment: file,
                                    onRemove: { onRemoveAttachment(file.id) },
                                    onOpen: { onPreviewAttachment(file) }
                                )
                            }
                        }
                        .padding(.horizontal, 16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .frame(height: fileLinkListHeight)
                    .padding(.top, 6)
                }

                // One layout for both arrangements keeps the text view in place in the tree: re-hosting it
                // would drop the keyboard.
                ComposerCardLayout(isOneRow: usesOneRowCard, usesAccessibilityLayout: usesAccessibilityLayout) {
                    ComposerTextInputView(
                        text: draftBinding,
                        revision: draftWriteRevision,
                        isFocused: $isFocused,
                        inputHeight: $textInputHeight,
                        measuredHeight: $textFieldHeight,
                        oneLineHeight: $textLineHeight,
                        isDisabled: isReadOnly || (isAnsweringClarification && isSending),
                        isKeyboardSendEnabled: !showsStopButton && !isActionButtonDisabled,
                        keyboardSendKey: ComposerSendKey.storedValue(sendKeyRawValue),
                        alternateSendBehavior: StreamingSendBehavior.storedValue(streamingSendBehaviorRawValue).alternate,
                        verticalPadding: textFieldVerticalPadding,
                        onKeyboardSend: actionButtonTapped(behavior:),
                        onPasteFileProviders: onPasteFileProviders,
                        onPasteFileURLs: onPasteFileURLs,
                        onPasteImageProviders: onPasteImageProviders,
                        onPasteImages: onPasteImages,
                        caret: caret,
                        placeholder: isAnsweringClarification ? "Type a response" : "Ask anything... /commands",
                        // One line, scrolling inside it.
                        maximumInputHeight: maximumTextInputHeight,
                        maximumMeasuredHeight: tabletopHeight == nil ? 96 : maximumTextInputHeight
                    )
                    HStack(spacing: 12) { leadingComposerControls }
                    HStack(spacing: 12) { trailingComposerControls }
                }
            }
        }
    }

    @ViewBuilder
    private var trailingComposerControls: some View {
        if !isAnsweringClarification {
            voiceButton
            contextIndicator
        }
        if showsTalkButton { talkButton } else { actionButton }
    }

    /// The Talk button takes Send's place while there is nothing to send (TAL-1474).
    private var showsTalkButton: Bool {
        onStartTalk != nil && showsTalkModeControl && !isAnsweringClarification && !isReadOnly
            && trimmedDraftMessage.isEmpty && viewModel.attachmentCoordinator.composerAttachments.isEmpty && !viewModel.voiceInput.isListening
            && !isSending && !showsStopButton && !isCompressingSession && !voiceNoteRecorder.isRecording
    }

    private var talkButton: some View {
        ComposerSendButton(
            glyph: .symbol("waveform"),
            background: actionButtonBackground(isDisabled: false),
            foreground: actionButtonForeground(isDisabled: false),
            size: actionButtonSize,
            iconSize: actionIconSize,
            accessibilityLabel: TalkModeControl.name,
            options: [],
            isDisabled: false,
            onTap: { onStartTalk?() },
            onOption: { _ in }
        )
    }

    private var maximumTextInputHeight: CGFloat { cardSizing.maximumInputHeight }

    /// The control strip folds away while the card is in one row (TAL-680).
    private var usesOneRowCard: Bool { cardSizing.usesOneRowCard }

    private var cardSizing: ComposerCardSizing {
        ComposerCardSizing(
            availableHeight: availableHeight,
            tabletopHeight: tabletopHeight,
            twoRowCardHeight: twoRowComposerHeight,
            twoRowInputHeight: twoRowInputHeight,
            oneLineInputHeight: textLineHeight,
            allowsOneRowCard: !usesSingleLineShell && !isAnsweringClarification
        )
    }

    private func recordTwoRowComposerHeight(_ height: CGFloat, inputHeight: CGFloat?) {
        // Resolve both bounds in the same layout pass; the input binding can already describe the next one.
        guard !usesSingleLineShell, !usesOneRowCard, let inputHeight, inputHeight > 0 else { return }
        // The text's cap is computed from these, so a sub-point wobble in the measured anchor (22 against
        // 21.99999999999997) must not be recorded: each write would resize the text and measure it again, forever.
        guard abs(height - twoRowComposerHeight) >= 0.5 || abs(inputHeight - twoRowInputHeight) >= 0.5 else { return }
        twoRowComposerHeight = height
        twoRowInputHeight = inputHeight
    }

    private var voiceButton: some View {
        ComposerVoiceControlButton(
            isListening: viewModel.voiceInput.isListening,
            isDisabled: isVoiceInputDisabled,
            color: metaControlColor,
            isRecordingVoiceNote: voiceNoteRecorder.isRecording,
            onTap: toggleVoiceInput,
            onRecordingStart: startVoiceNoteRecording,
            onRecordingDragChanged: { height in
                voiceNoteCancelArmed = ComposerVoiceNoteGesture.isCancelArmed(dragTranslationHeight: height)
            },
            onRecordingEnd: { height in
                finishVoiceNote(translationHeight: height)
            }
        )
    }

    private var actionButton: some View {
        ComposerSendButton(
            glyph: actionButtonGlyph,
            background: actionButtonBackground,
            foreground: actionButtonForeground,
            size: actionButtonSize,
            iconSize: actionIconSize,
            accessibilityLabel: isAnsweringClarification
                ? (clarificationPrompt?.isLastQuestion == false ? "Next" : "Submit clarification")
                : (showsStopButton ? "Stop response" : "Send"),
            options: sendOptions,
            isDisabled: isActionButtonDisabled,
            onTap: { actionButtonTapped(behavior: nil) },
            onOption: sendOptionPicked
        )
    }

    private var actionButtonGlyph: ComposerSendButton.Glyph {
        if isSending || isCancellingStream || isCompressingSession { return .progress }
        if showsStopButton { return .symbol("stop.fill") }
        return .symbol(clarificationPrompt?.isLastQuestion == false ? "arrow.right" : "arrow.up")
    }

    private func loadSlashAutocompleteSubArgsIfNeeded() async {
        guard showsSlashAutocomplete else {
            return
        }

        guard parsedSlashQuery.isSubArgMode,
              let command = parsedSlashQuery.command
        else {
            await viewModel.loadSkillSlashSuggestions()
            return
        }

        switch command.subArgs {
        case .workspaces:
            await viewModel.loadWorkspaceSuggestions(prefix: parsedSlashQuery.argQuery)
        case .personalities:
            await viewModel.loadPersonalitySuggestions()
        case .skills:
            await viewModel.loadSkillSlashSuggestions()
        case .models, .reasoningLevels, .goalActions, .none:
            break
        }
    }

    private var composerPlusMenu: some View {
        ChatUIKitMenuButton(horizontalPadding: 8, verticalPadding: 8) {
            Image(systemName: "plus")
                .font(.system(size: plusIconSize, weight: .regular))
                .foregroundStyle(metaControlColor)
                .frame(width: plusButtonSize, height: plusButtonSize)
                .chatMinimumHitTarget(in: Circle())
        } menu: {
            composerOptionsMenu()
        }
        .tint(metaControlColor)
        .disabled(isConfigurationControlDisabled)
        .accessibilityLabel("Composer options")
    }

    private func composerOptionsMenu() -> UIMenu {
        UIMenu(title: "", children: [
            UIMenu(
                title: String(localized: "Attach"),
                options: [.displayInline],
                children: [
                    UIAction(
                        title: String(localized: "Attach File"),
                        image: UIImage(systemName: "paperclip")
                    ) { _ in
                        Task { @MainActor in
                            prepareForComposerPresentation()
                            showFileImporter = true
                        }
                    },
                    UIAction(
                        title: String(localized: "Photos"),
                        image: UIImage(systemName: "photo.on.rectangle")
                    ) { _ in
                        Task { @MainActor in
                            prepareForComposerPresentation()
                            showPhotoPicker = true
                        }
                    },
                    UIAction(
                        title: String(localized: "Camera"),
                        image: UIImage(systemName: "camera"),
                        attributes: UIImagePickerController.isSourceTypeAvailable(.camera) ? [] : .disabled
                    ) { _ in
                        Task { @MainActor in
                            prepareForComposerPresentation()
                            showCameraPicker = true
                        }
                    }
                ]
            )
        ])
    }

    /// Every configuration control, one tap away in the strip under the card (TAL-629). It stays up
    /// with the keyboard and in the one-line shell; a clarification or a read-only session hides it, and
    /// so does the chevron beside +, until it is tapped again (TAL-630), and a short pane's one-row card
    /// (TAL-680).
    @ViewBuilder
    private var controlStrip: some View {
        if showsControlStrip {
            ComposerSecondaryControlsView(
                state: secondaryControlsState,
                onChooseWorkspace: {
                    prepareForComposerPresentation()
                    showsWorkspaceSheet = true
                },
                onChooseToolsets: {
                    prepareForComposerPresentation()
                    showsToolsetsSheet = true
                },
                onSelectProfile: onSelectProfile,
                onSelectGitBranch: onSelectGitBranch,
                onCreateGitBranch: onCreateGitBranch,
                onRefreshGitBranches: { Task { await gitViewModel.loadBranches() } },
                onSelectExecutionMode: onSelectExecutionMode
            ) {
                modelButton
            }
            // The chevron, or the one-row card, folds it away in place: taking it out of the layout re-hosts
            // the card's text view, which drops the keyboard.
            .frame(height: showsControlStripContent ? nil : 0, alignment: .top)
            .clipped()
            .opacity(showsControlStripContent ? 1 : 0)
            .allowsHitTesting(showsControlStripContent)
            .accessibilityHidden(!showsControlStripContent)
            .transition(ChatMotion.bottomOverlayTransition(reduceMotion: reduceMotion))
        }
    }

    /// Pending photos go in the strip above the card; every other attachment is a file link in it.
    private var pendingPhotos: [PendingAttachment] {
        viewModel.attachmentCoordinator.composerAttachments.filter(\.isImage)
    }

    private var pendingFiles: [PendingAttachment] {
        viewModel.attachmentCoordinator.composerAttachments.filter { !$0.isImage }
    }

    /// One 44 pt row per file, up to three; more scroll.
    private var fileLinkListHeight: CGFloat {
        CGFloat(min(pendingFiles.count, 3)) * 44
    }

    private var showsControlStrip: Bool {
        !isAnsweringClarification && !isReadOnly
    }

    private var showsStripUnderCard: Bool {
        showsControlStrip && showsControlStripContent
    }

    /// The chevron's choice, except in the one-row card, which has no room for the strip (TAL-680).
    private var showsControlStripContent: Bool {
        (tabletopHeight != nil || isControlStripExpanded) && !usesOneRowCard
    }

    /// + and, beside it, the chevron that shows or hides the control strip; the one-row card has no strip to show.
    @ViewBuilder
    private var leadingComposerControls: some View {
        if !isAnsweringClarification {
            composerPlusMenu
        }
        if showsControlStrip, !usesOneRowCard {
            controlStripToggle
        }
    }

    /// Tabletop keeps the strip visible without changing the user's flat-layout preference.
    private var controlStripToggle: some View {
        Button {
            isControlStripExpanded.toggle()
        } label: {
            Image(systemName: "chevron.down")
                .font(.system(size: plusIconSize * 0.62, weight: .semibold))
                .rotationEffect(.degrees(showsControlStripContent ? 0 : 180))
                .foregroundStyle(metaControlColor)
                .frame(width: plusButtonSize, height: plusButtonSize)
                .chatMinimumHitTarget(in: Circle())
        }
        .buttonStyle(.chatTactile(.icon))
        .disabled(tabletopHeight != nil)
        .accessibilityLabel(showsControlStripContent ? "Hide composer controls" : "Show composer controls")
    }

    @ViewBuilder
    private var contextIndicator: some View {
        if showsContextUsageControl {
            ContextWindowIndicatorView(snapshot: viewModel.contextWindowSnapshot)
        }
    }

    private var metaControlFont: Font {
        AppFont.footnote()
    }

    private var metaChevronFont: Font {
        AppFont.caption2()
    }

    private var usesAccessibilityLayout: Bool {
        dynamicTypeSize.isAccessibilitySize
    }

    private var secondaryControlsState: ComposerSecondaryControlsState {
        ComposerSecondaryControlsState(
            workspaceTitle: showsWorkspaceControl ? workspaceTitle : nil,
            profileOptions: viewModel.profileOptions,
            selectedProfileName: viewModel.selectedProfileName,
            selectedProfileTitle: showsProfileControl && !viewModel.isSingleProfileMode ? viewModel.selectedProfileTitle : nil,
            gitBranch: showsGitBranchControl && showsGitControls && gitViewModel.hasRepository
                ? ComposerSecondaryControlsState.GitBranch(
                    currentName: gitViewModel.currentBranchName,
                    branches: gitViewModel.branches,
                    isLoading: gitViewModel.isLoadingBranches,
                    isSwitching: gitViewModel.isSwitchingBranch
                )
                : nil,
            toolsetsTitle: viewModel.sessionToolsets?.title,
            toolsetsAccessibilityValue: viewModel.sessionToolsets?.accessibilityValue,
            executionModes: executionModes,
            selectedExecutionMode: selectedExecutionMode,
            isDisabled: isConfigurationControlDisabled,
            workspaceIsDisabled: isModelAndWorkspaceControlDisabled
        )
    }

    private var modelButton: some View {
        ChatUIKitMenuButton(horizontalPadding: 0, verticalPadding: 14, primaryAction: {
            prepareForComposerPresentation()
            onModelPickerPresentationChange(true)
            showsAllModelsSheet = true
        }, showsMenu: false) {
            ComposerMetaControlLabel(
                title: viewModel.selectedModelTitle, systemImage: nil, maxWidth: nil,
                color: metaControlColor, controlFont: metaControlFont, chevronFont: metaChevronFont,
                providerID: viewModel.selectedModelProviderID, summary: modelSummary
            )
        } menu: { UIMenu() }
        .disabled(isModelAndWorkspaceControlDisabled)
        .accessibilityLabel("Select model")
        .accessibilityValue([viewModel.selectedModelTitle, modelSummary].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier("composer-model-button")
    }

    private var modelSummary: String? {
        guard !usesAccessibilityLayout else { return nil }
        if viewModel.isResettingOwnerReasoning { return String(localized: "Profile Default") }
        if viewModel.ownerAttachment != nil, viewModel.showsReasoningEffortControl, viewModel.selectedReasoningEffort == nil {
            return String(localized: "Provider Default")
        }
        return ReasoningEffortOption.summary(selectedEffort: viewModel.selectedReasoningEffort,
            supportedEfforts: viewModel.supportedReasoningEfforts, showsEffort: viewModel.showsReasoningEffortControl)
    }

    private func selectModel(_ option: ModelCatalogOption, effort: String? = nil) {
        recentModelKeys = ModelRecentsStore.shared.recordRecent(option)
        Task {
            guard viewModel.pendingActionCoordinator.clarificationPrompt == nil,
                  await viewModel.selectComposerModel(option, reasoningEffort: effort) else { return }
            ChatHaptics.configurationSelected(isEnabled: isHapticsEnabled)
        }
    }

    private func selectWorkspace(_ path: String) async {
        guard viewModel.pendingActionCoordinator.clarificationPrompt == nil,
              await viewModel.selectWorkspacePath(path) else { return }
        ChatHaptics.configurationSelected(isEnabled: isHapticsEnabled)
    }

    private func selectReasoningEffort(_ effort: String?) {
        Task {
            guard viewModel.pendingActionCoordinator.clarificationPrompt == nil,
                  await viewModel.selectReasoningEffort(effort) else { return }
            ChatHaptics.configurationSelected(isEnabled: isHapticsEnabled)
        }
    }

    /// Either reason the composer cannot send: offline cache browsing, or a
    /// session the server owns as view-only.
    private var isReadOnly: Bool {
        viewModel.isViewingCachedData || viewModel.isComposerReadOnly
    }

    private var composerStatusText: String? { composerStatus?.text }

    private func resetDismissedStatus(_: String?, _ text: String?) {
        if text != dismissedStatusText { dismissedStatusText = nil }
    }

    /// The composer status unless the user closed it.
    private var visibleComposerStatus: (text: String, level: SessionNotice.Level, onDismiss: (() -> Void)?)? {
        composerStatus.flatMap { $0.text == dismissedStatusText ? nil : $0 }
    }

    private var composerStatus: (text: String, level: SessionNotice.Level, onDismiss: (() -> Void)?)? {
        let dismissError = { viewModel.clearComposerErrors(modelPreferences: modelPreferences) }
        if viewModel.isViewingCachedData {
            return (String(localized: "Reconnect to send messages."), .info, nil)
        } else if viewModel.isComposerReadOnly {
            return (viewModel.isVerifyingSessionAccess ? String(localized: "Checking access...") : readOnlyStatusText, .info, nil)
        } else if let owner = viewModel.ownerAttachment, !owner.canSubmit {
            return (owner.hasUnknownAdmission
                ? String(localized: "Retry or discard the unknown input first.")
                : String(localized: "The owning Agent isn't taking input."), .info, nil)
        } else if isWaitingForStream && isCancellingStream {
            return (String(localized: "Stopping response..."), .info, nil)
        } else if let uploadAttachmentErrorMessage {
            return (uploadAttachmentErrorMessage, .error, { viewModel.attachmentCoordinator.setUploadAttachmentError(nil) })
        } else if viewModel.isSendingVoiceNote {
            return (String(localized: "Sending voice note..."), .info, nil)
        } else if isUploadingAttachment {
            return (String(localized: "Uploading attachment..."), .info, nil)
        } else if let errorMessage {
            return (errorMessage, .error, dismissError)
        } else if let preferenceError = modelPreferences?.preferenceError {
            return (preferenceError, .error, dismissError)
        } else if let configurationErrorMessage {
            return (configurationErrorMessage, .error, dismissError)
        } else if let ownerModelChangeMessage {
            return (ownerModelChangeMessage, .error, nil)
        } else if let warningMessage {
            // The server sends it as a `warning` stream event.
            return (warningMessage, .warn, nil)
        } else if viewModel.isUpdatingComposerConfiguration {
            return (String(localized: "Updating composer settings..."), .info, nil)
        }

        return nil
    }

    /// The server's reason an owner chat is read-only (TAL-1043), else the generic notice.
    private var readOnlyStatusText: String {
        switch viewModel.ownerAttachment?.reason {
        case "served_profile_sessions_unavailable":
            String(localized: "This gateway's chats are read-only here.")
        default:
            viewModel.ownerAttachment.map { !$0.isAttached } == true
                ? String(localized: "The owning Agent is unavailable.")
                : String(localized: "This session is read-only.")
        }
    }

    private var voiceStatus: ComposerVoiceStatus? {
        switch viewModel.voiceInput.state {
        case .listening:
            return ComposerVoiceStatus(text: String(localized: "Listening..."), systemImage: "waveform", isError: false)
        case .serverListening:
            return ComposerVoiceStatus(text: String(localized: "Recording..."), systemImage: "mic.fill", isError: false)
        case .transcribing:
            return ComposerVoiceStatus(text: String(localized: "Transcribing..."), systemImage: "waveform", isError: false)
        case .requestingPermission:
            return ComposerVoiceStatus(
                text: String(localized: "Requesting voice permissions..."),
                systemImage: "mic.badge.plus",
                isError: false
            )
        case .idle:
            break
        }

        if let errorMessage = viewModel.voiceInput.errorMessage {
            return ComposerVoiceStatus(
                text: errorMessage,
                systemImage: "exclamationmark.triangle",
                isError: true
            )
        }

        return nil
    }

    /// Voice-note status shown above the composer when *not* actively recording
    /// (the recording bar covers that case): the permission prompt and recorder
    /// errors like a denied microphone.
    private var voiceNoteStatus: ComposerVoiceStatus? {
        if voiceNoteRecorder.isRequestingPermission {
            return ComposerVoiceStatus(
                text: String(localized: "Requesting microphone access..."),
                systemImage: "mic.badge.plus",
                isError: false
            )
        }

        if let errorMessage = voiceNoteRecorder.errorMessage {
            return ComposerVoiceStatus(
                text: errorMessage,
                systemImage: "exclamationmark.triangle",
                isError: true
            )
        }

        return nil
    }

    private var metaControlColor: Color {
        Color(.secondaryLabel)
    }

    private var workspaceTitle: String {
        let name: String?
        if let optimisticWorkspacePath {
            // An unsent pick shows its registry entry's name until the server reports the session's.
            name = viewModel.workspaceRoots.first(where: { $0.path == optimisticWorkspacePath })?.name
        } else {
            name = viewModel.selectedWorkspaceName
        }
        guard let name, !name.isEmpty else {
            return String(localized: "Workspace")
        }

        return name
    }

    private var displayedWorkspacePath: String? {
        optimisticWorkspacePath ?? viewModel.selectedWorkspacePath
    }

    private var isModelAndWorkspaceControlDisabled: Bool {
        isAnsweringClarification || isReadOnly || isSending || isCompressingSession || (isWaitingForStream && viewModel.ownerAttachment == nil) || viewModel.isUpdatingComposerConfiguration
            || sessionStart != nil || viewModel.ownerAttachment.map { !$0.isAttached || $0.revision == nil || $0.executionGeneration == nil } == true
    }

    /// Profile, toolsets and files have no composer owner control here.
    private var isConfigurationControlDisabled: Bool {
        isModelAndWorkspaceControlDisabled || viewModel.ownerAttachment != nil
    }

    private var hasUnreadyAttachments: Bool {
        viewModel.attachmentCoordinator.composerAttachments.contains { !$0.isReadyToSend && (viewModel.hasSession || $0.uploadPhase != .staged) }
    }

    private var isVoiceInputDisabled: Bool {
        guard !isAnsweringClarification else { return true }
        if viewModel.voiceInput.isListening {
            return false
        }

        return isReadOnly
            || isSending
            || isCompressingSession
            || isWaitingForStream
            || isUploadingAttachment
            || hasUnreadyAttachments
            || viewModel.isUpdatingComposerConfiguration
            || viewModel.voiceInput.isRequestingPermission
    }

    /// Whether a hold-to-record gesture is allowed to start a new voice note.
    /// Recording mid-stream is fine (it queues like any send), so unlike dictation
    /// this does not block on `isWaitingForStream`.
    private var isVoiceNoteRecordingDisabled: Bool {
        isAnsweringClarification || isReadOnly || sessionStart != nil || viewModel.ownerAttachment?.canAttach == false
            || isSending
            || viewModel.isSendingVoiceNote
            || (viewModel.pendingVoiceDraft != nil)
            || isCompressingSession
            || isUploadingAttachment
            || viewModel.isUpdatingComposerConfiguration
    }

    private var actionButtonBackground: Color { actionButtonBackground(isDisabled: isActionButtonDisabled) }

    /// Send's tint rule, which the Talk button follows while it is always enabled (TAL-1474).
    private func actionButtonBackground(isDisabled: Bool) -> Color {
        if PrimaryActionTintSettings.usesThemeColor(
            isEnabled: tintsPrimaryActions,
            controlIsEnabled: !isDisabled
        ) {
            return HeaderLogoColor.color(for: headerLogoColorHex)
        }

        if isDisabled {
            return colorScheme == .dark ? Color.white.opacity(0.18) : Color.black.opacity(0.12)
        }

        return colorScheme == .dark ? .white : .black
    }

    private var actionButtonForeground: Color { actionButtonForeground(isDisabled: isActionButtonDisabled) }

    private func actionButtonForeground(isDisabled: Bool) -> Color {
        if PrimaryActionTintSettings.usesThemeColor(
            isEnabled: tintsPrimaryActions,
            controlIsEnabled: !isDisabled
        ) {
            return HeaderLogoColor.prefersDarkForeground(for: headerLogoColorHex) ? .black : .white
        }

        if isDisabled {
            return Color(.secondaryLabel)
        }

        return colorScheme == .dark ? .black : .white
    }

    private var isComposerExpanded: Bool {
        draftMessage.contains("\n") || textFieldHeight > 44
    }

    private var composerCornerRadius: CGFloat {
        if talkStrip != nil { return 29 }
        return usesSingleLineShell ? 28 : (isComposerExpanded ? 26 : 22)
    }

    private var usesSingleLineShell: Bool {
        tabletopHeight == nil && !isAnsweringClarification && ((isChromeCompactWithoutDraft && draftMessage.isEmpty) || (
            !isFocused
                && draftMessage.isEmpty
                && viewModel.attachmentCoordinator.composerAttachments.isEmpty
                && !requiresExpandedPresentation
        ))
    }

    private var requiresExpandedPresentation: Bool {
        isAnsweringClarification || visibleComposerStatus != nil
            || voiceStatus != nil
            || voiceNoteStatus != nil
            || voiceNoteRecorder.isRecording
            || showsSlashAutocomplete
            || showsAllModelsSheet
            || showsWorkspaceSheet
            || showPhotoPicker
            || showCameraPicker
            || showFileImporter
            || noticeMessage != nil
    }

    private var textFieldVerticalPadding: CGFloat {
        isComposerExpanded ? 12 : 14
    }

    private var trimmedDraftMessage: String {
        draftMessage.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var showsStopButton: Bool {
        !isAnsweringClarification && isWaitingForStream && trimmedDraftMessage.isEmpty && viewModel.attachmentCoordinator.composerAttachments.isEmpty
    }

    private var isActionButtonDisabled: Bool {
        // A new chat accepts local intent while creation runs; the shared send owns the pending row.
        if isReadOnly { return true }
        if sessionStart == .failed(canRetry: false) { return true }

        if isAnsweringClarification {
            return (trimmedDraftMessage.isEmpty && viewModel.pendingActionCoordinator.clarificationSelectedChoices.isEmpty) || isSending
        }

        if showsStopButton {
            return isCancellingStream || viewModel.ownerAttachment?.canInterrupt == false
        }
        if viewModel.ownerAttachment?.canSubmit == false { return true }

        // While creation runs, only a slash command that sends a message can wait for it; after a refusal,
        // Send retries the start for any command.
        if sessionStart == .starting, trimmedDraftMessage.hasPrefix("/") {
            guard !isWaitingForStream,
                  let message = SlashCommandExecutor.parse(trimmedDraftMessage, catalog: viewModel.agentCommands)?.messageForIdleSend,
                  !message.isEmpty || !viewModel.attachmentCoordinator.composerAttachments.isEmpty else { return true }
        }

        return (trimmedDraftMessage.isEmpty && viewModel.attachmentCoordinator.composerAttachments.isEmpty)
            || isSending
            || isCompressingSession
            || isUploadingAttachment
            || hasUnreadyAttachments
            || viewModel.isUpdatingComposerConfiguration
    }

    private func actionButtonTapped(behavior: StreamingSendBehavior?) {
        guard !isActionButtonDisabled else { return }
        if showsStopButton {
            onCancel()
        } else {
            submitDraft(as: nil, behavior: behavior)
        }
    }

    private func sendOptionPicked(_ action: ComposerSendButton.Option.Action) {
        switch action {
        case .behavior(let behavior):
            submitDraft(as: nil, behavior: behavior)
        case .command(let command):
            submitDraft(as: command)
        }
    }

    private func submitDraft(as command: String?, behavior: StreamingSendBehavior? = nil) {
        if viewModel.voiceInput.isListening {
            viewModel.voiceInput.stopBeforeSubmittingDraft()
        }
        if let command {
            onSendAs(command)
        } else {
            onSend(behavior)
        }
    }

    private var sendOptions: [ComposerSendButton.Option] {
        // An owner orders input during a run itself, so there is no steer, queue or interrupt to choose (TAL-1043).
        guard sessionStart == nil, !isAnsweringClarification, !showsStopButton, !isActionButtonDisabled, viewModel.ownerAttachment == nil else { return [] }
        return ComposerSendButton.options(
            isWaitingForStream: isWaitingForStream,
            carriesFiles: !viewModel.attachmentCoordinator.composerAttachments.isEmpty,
            defaultBehavior: StreamingSendBehavior.storedValue(streamingSendBehaviorRawValue)
        )
    }

    /// Starts dictation once for a composer opened by the "New Chat with Voice" intent (#338),
    /// mirroring a mic tap. Gated so it fires a single time, only while the app is active and
    /// the mic is free; the reused tap path handles the mic/speech permission prompt and surfaces
    /// a clear error if access is denied, so a denied/undetermined mic degrades gracefully.
    @MainActor
    private func autoStartVoiceInputIfNeeded() {
        guard autoStartsVoiceInput, !didAutoStartVoiceInput else { return }
        guard scenePhase == .active else { return }
        didAutoStartVoiceInput = true
        guard !viewModel.voiceInput.isListening, !isVoiceInputDisabled else { return }
        toggleVoiceInput()
    }

    @MainActor
    private func toggleVoiceInput() {
        Task { await performVoiceInputToggle() }
    }

    @MainActor
    private func performVoiceInputToggle() async {
        guard !isVoiceInputDisabled else { return }
        viewModel.voiceInput.apiClient = viewModel.client
        viewModel.voiceInput.providerPreference = ComposerSTTProviderPreference.storedValue(sttProviderPreferenceRawValue)
        await viewModel.voiceInput.toggle(currentDraft: draftMessage, selection: caret.selection(forDictatingInto: draftMessage))
    }

    /// Hold recognized → start recording a voice note. Gated by the recording
    /// disabled conditions; stops dictation first if it's running.
    @MainActor
    private func startVoiceNoteRecording() {
        guard !isVoiceNoteRecordingDisabled, !voiceNoteRecorder.isRecording else { return }

        if viewModel.voiceInput.isListening {
            viewModel.voiceInput.stopKeepingTranscript()
        }
        voiceNoteCancelArmed = false
        Task { await voiceNoteRecorder.begin() }
    }

    /// Finger lifted (or max duration hit). Cancels if slid up past the threshold,
    /// otherwise stops and sends the clip.
    @MainActor
    private func finishVoiceNote(translationHeight: CGFloat) {
        let shouldCancel = ComposerVoiceNoteGesture.isCancelArmed(dragTranslationHeight: translationHeight)
        voiceNoteCancelArmed = false

        guard !shouldCancel else {
            voiceNoteRecorder.cancel()
            return
        }

        guard let note = voiceNoteRecorder.finish() else { return }
        onSendVoiceNote(note.data, note.filename)
    }

    @MainActor
    private func cancelVoiceNote() {
        voiceNoteCancelArmed = false
        voiceNoteRecorder.cancel()
    }

    /// A composer that cannot take input refuses a drop: offline, view-only, answering a question, or before its
    /// session exists.
    private var acceptsDrops: Bool {
        !isReadOnly && !isAnsweringClarification && sessionStart == nil
    }

    /// The items of a drop this composer takes, in the drop's order; none refuses the drop. An owner-attached chat that
    /// takes no attachments still takes dropped text.
    private func droppableItems(_ providers: [NSItemProvider]) -> [(NSItemProvider, ComposerDropItem)] {
        guard acceptsDrops else { return [] }
        let canAttach = viewModel.ownerAttachment?.canAttach != false
        return providers.compactMap { provider in ComposerDropItem(provider).map { (provider, $0) } }
            .filter { canAttach || $0.1 != .attachment }
    }

    /// One drop onto the composer (TAL-1461): its images and files stage as attachments, its links and text go into the
    /// draft at the caret, each in the drop's order. Focus returns to the editor.
    private func acceptDrop(_ items: [(NSItemProvider, ComposerDropItem)]) {
        let attachments = items.filter { $0.1 == .attachment }.map(\.0)
        if !attachments.isEmpty {
            deferredUploadFocusPhase = .waitingForUploadStart(afterGeneration: viewModel.attachmentCoordinator.uploadStartGeneration)
            onDropAttachmentProviders(attachments)
        }
        Task { @MainActor in
            for (provider, item) in items {
                guard let text = await item.draftText(from: provider) else { continue }
                caret.insert(text, into: draftBinding)
            }
            requestTextViewFocusIfPossible()
        }
    }

    private var canFocusTextView: Bool {
        !isReadOnly && !isUploadingAttachment && uploadAttachmentErrorMessage == nil
    }

    private func prepareForComposerPresentation() {
        shouldRestoreFocusAfterPresentation = isFocused
        if isFocused {
            isFocused = false
        }
    }

    private func restoreFocusAfterPresentationIfNeeded() {
        guard shouldRestoreFocusAfterPresentation else { return }
        shouldRestoreFocusAfterPresentation = false
        requestTextViewFocusIfPossible()
    }

    private func restoreFocusAfterPresentationDismissalSettles() {
        guard shouldRestoreFocusAfterPresentation else { return }

        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 80_000_000)
            guard shouldRestoreFocusAfterPresentation else { return }
            restoreFocusAfterPresentationIfNeeded()
        }
    }

    private func deferFocusRestoreUntilUploadCompletes() {
        guard shouldRestoreFocusAfterPresentation else { return }
        shouldRestoreFocusAfterPresentation = false
        deferredUploadFocusPhase = .waitingForUploadStart(afterGeneration: viewModel.attachmentCoordinator.uploadStartGeneration)
    }

    private func handleDeferredUploadStart(_ newGeneration: Int) {
        guard case let .waitingForUploadStart(afterGeneration) = deferredUploadFocusPhase,
              newGeneration > afterGeneration
        else { return }

        if viewModel.attachmentCoordinator.uploadInFlightCount == 0 {
            restoreFocusAfterDeferredUploadIfNeeded()
        } else {
            deferredUploadFocusPhase = .waitingForUploadsToFinish
        }
    }

    private func handleDeferredUploadCountChange(_ newCount: Int) {
        guard case .waitingForUploadsToFinish = deferredUploadFocusPhase else { return }
        if newCount == 0 {
            restoreFocusAfterDeferredUploadIfNeeded()
        }
    }

    private func restoreFocusAfterDeferredUploadIfNeeded() {
        guard deferredUploadFocusPhase != .none else { return }
        deferredUploadFocusPhase = .none
        requestTextViewFocusIfPossible()
    }

    private func requestTextViewFocusIfPossible() {
        guard canFocusTextView else { return }

        Task { @MainActor in
            await Task.yield()
            guard canFocusTextView else { return }
            isFocused = true
        }
    }

    private func isFileImporterCancellation(_ error: Error) -> Bool {
        let nsError = error as NSError
        return nsError.domain == NSCocoaErrorDomain
            && nsError.code == CocoaError.Code.userCancelled.rawValue
    }
}

/// The send button (TAL-630): a tap sends, a long press lists the other ways to send the draft. The menu is
/// UIKit's, so it leaves the keyboard up (`contextMenu` took focus) and a streaming reply's constant redraws
/// cannot rebuild it under a finger, which dropped the choice from a SwiftUI `Menu` (TAL-648).
struct ComposerSendButton: View {
    enum Glyph {
        case progress
        case symbol(String)
    }

    struct Option: Equatable {
        enum Action: Equatable {
            /// Sends the draft this way during a reply, leaving the "While responding" setting alone.
            case behavior(StreamingSendBehavior)
            /// Sends the draft as this slash command.
            case command(String)
        }

        let title: String
        var subtitle: String? = nil
        let systemImage: String
        let action: Action
        var isDefault = false
    }

    /// Long-pressing Send offers the other ways to send the draft, so no one types `/queue` (TAL-630). During a
    /// reply it lists Steer, Queue and Stop and send for this message alone, checking the one a tap does (TAL-445).
    /// Steer, side questions and background tasks cannot carry files, so staged files hide them; a side
    /// question waits for the running reply, so it shows only between replies.
    static func options(
        isWaitingForStream: Bool,
        carriesFiles: Bool,
        defaultBehavior: StreamingSendBehavior
    ) -> [Option] {
        var options: [Option] = []
        if isWaitingForStream {
            let tapBehavior = defaultBehavior.sending(withFiles: carriesFiles)
            for behavior in [StreamingSendBehavior.steer, .queue, .interrupt]
            where behavior.sending(withFiles: carriesFiles) == behavior {
                options.append(option(for: behavior, isDefault: behavior == tapBehavior))
            }
        } else if !carriesFiles {
            options.append(.init(title: String(localized: "Side question"), systemImage: "bubble.left.and.text.bubble.right", action: .command("btw")))
        }
        if !carriesFiles {
            options.append(.init(title: String(localized: "Run in background"), systemImage: "square.stack.3d.down.right", action: .command("background")))
        }
        return options
    }

    /// Stop and send's setting description is its title, so it goes without a subtitle.
    private static func option(for behavior: StreamingSendBehavior, isDefault: Bool) -> Option {
        switch behavior {
        case .steer:
            .init(title: String(localized: "Steer"), subtitle: behavior.settingsDescription, systemImage: "arrow.turn.down.right", action: .behavior(behavior), isDefault: isDefault)
        case .queue:
            .init(title: String(localized: "Queue"), subtitle: behavior.settingsDescription, systemImage: "text.badge.plus", action: .behavior(behavior), isDefault: isDefault)
        case .interrupt:
            .init(title: String(localized: "Stop and send"), systemImage: "stop.circle", action: .behavior(behavior), isDefault: isDefault)
        }
    }

    let glyph: Glyph
    let background: Color
    let foreground: Color
    let size: CGFloat
    let iconSize: CGFloat
    let accessibilityLabel: String
    let options: [Option]
    let isDisabled: Bool
    let onTap: () -> Void
    let onOption: (Option.Action) -> Void

    var body: some View {
        ChatUIKitMenuButton(horizontalPadding: 8, verticalPadding: 8, primaryAction: onTap, showsMenu: !options.isEmpty) {
            Group {
                switch glyph {
                case .progress:
                    ProgressView()
                        .tint(foreground)
                        .scaleEffect(0.82)
                case .symbol(let name):
                    Image(systemName: name)
                        .font(.system(size: iconSize, weight: .semibold))
                }
            }
            .frame(width: size, height: size)
            .background(background)
            .foregroundStyle(foreground)
            .clipShape(Circle())
            .chatMinimumHitTarget(in: Circle())
        } menu: {
            UIMenu(children: options.map { option in
                UIAction(
                    title: option.title,
                    subtitle: option.subtitle,
                    image: UIImage(systemName: option.systemImage),
                    state: option.isDefault ? .on : .off
                ) { _ in onOption(option.action) }
            })
        }
        .disabled(isDisabled)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityActions {
            ForEach(options, id: \.title) { option in
                Button(option.title) { onOption(option.action) }
            }
        }
    }
}

/// What one dropped item becomes in the composer (TAL-1461), judged in the paste configuration's order.
enum ComposerDropItem: Equatable {
    /// An image or a file, staged as an attachment.
    case attachment
    /// A web link, inserted as its address and a space.
    case link
    /// Text, rich text flattened, inserted as it is.
    case text

    static let types: [UTType] = [.image, .fileURL, .url, .text, .item]

    init?(_ provider: NSItemProvider) {
        guard !provider.hasItemConformingToTypeIdentifier(SidebarChatDrag.typeIdentifier) else { return nil }
        func conforms(_ type: UTType) -> Bool { provider.hasItemConformingToTypeIdentifier(type.identifier) }
        // Files hands a dragged file over as its contents under the file's name, so a named item is a file even when
        // its contents are text.
        let isNamedFile = provider.suggestedName.map { !URL(fileURLWithPath: $0).pathExtension.isEmpty } ?? false
        if conforms(.image) || conforms(.fileURL) {
            self = .attachment
        } else if conforms(.url) {
            self = .link
        } else if !isNamedFile, provider.canLoadObject(ofClass: NSString.self) || provider.canLoadObject(ofClass: NSAttributedString.self) {
            self = .text
        } else if !provider.registeredTypeIdentifiers.isEmpty {
            self = .attachment
        } else {
            return nil
        }
    }

    /// The text this item adds to the draft; nil for an attachment or an item that would not load.
    @MainActor
    func draftText(from provider: NSItemProvider) async -> String? {
        switch self {
        case .attachment:
            return nil
        case .link:
            return await Self.loadText(NSURL.self, from: provider) { $0.absoluteString.map { $0 + " " } }
        case .text:
            if provider.canLoadObject(ofClass: NSString.self) {
                return await Self.loadText(NSString.self, from: provider) { $0 as String }
            }
            return await Self.loadText(NSAttributedString.self, from: provider) { $0.string }
        }
    }

    @MainActor
    private static func loadText<Object: NSObject & NSItemProviderReading & SendableMetatype>(
        _ type: Object.Type,
        from provider: NSItemProvider,
        text: @escaping @Sendable (Object) -> String?
    ) async -> String? {
        await withCheckedContinuation { continuation in
            _ = provider.loadObject(ofClass: type) { object, _ in
                continuation.resume(returning: (object as? Object).flatMap(text))
            }
        }
    }
}

/// The composer's drop destination (TAL-1461): it outlines the card while an acceptable drop hovers, and refuses a drop
/// with nothing the composer takes.
private struct ComposerDropDelegate: DropDelegate {
    let accepted: ([NSItemProvider]) -> [(NSItemProvider, ComposerDropItem)]
    @Binding var isTargeted: Bool
    let perform: ([(NSItemProvider, ComposerDropItem)]) -> Void
    /// The surrounding conversation's sidebar chat destination, which takes such a drag over the composer too.
    let sidebarChat: SidebarChatDropDelegate?

    private func forwarded(_ info: DropInfo) -> SidebarChatDropDelegate? {
        sidebarChat.flatMap { $0.validateDrop(info: info) ? $0 : nil }
    }

    private func items(_ info: DropInfo) -> [(NSItemProvider, ComposerDropItem)] {
        accepted(info.itemProviders(for: ComposerDropItem.types))
    }

    func validateDrop(info: DropInfo) -> Bool {
        forwarded(info) != nil || !items(info).isEmpty
    }

    func dropEntered(info: DropInfo) {
        if let sidebarChat = forwarded(info) { return sidebarChat.dropEntered(info: info) }
        isTargeted = true
    }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        if let sidebarChat = forwarded(info) { return sidebarChat.dropUpdated(info: info) }
        return DropProposal(operation: validateDrop(info: info) ? .copy : .forbidden)
    }

    func dropExited(info: DropInfo) {
        if let sidebarChat = forwarded(info) { return sidebarChat.dropExited(info: info) }
        isTargeted = false
    }

    func performDrop(info: DropInfo) -> Bool {
        if let sidebarChat = forwarded(info) { return sidebarChat.performDrop(info: info) }
        isTargeted = false
        let items = items(info)
        guard !items.isEmpty else { return false }
        perform(items)
        return true
    }
}

/// A question panel at its displayed height, publishing its bounds for the composer to measure around it.
private struct QuestionPanelFrame: ViewModifier {
    struct Bounds: PreferenceKey {
        static var defaultValue: Anchor<CGRect>? { nil }
        static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) {
            value = nextValue() ?? value
        }
    }

    let height: CGFloat

    func body(content: Content) -> some View {
        content
            .frame(height: height)
            .clipped()
            .anchorPreference(key: Bounds.self, value: .bounds) { $0 }
    }
}
