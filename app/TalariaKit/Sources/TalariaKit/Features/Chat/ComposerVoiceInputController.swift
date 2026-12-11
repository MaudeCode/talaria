import AVFoundation
import Foundation
import Observation
import os
import OSLog
import Speech

@MainActor
@Observable
public final class ComposerVoiceInputController {
    /// Microphone capture belongs to one composer, including across split panes and windows.
    private static weak var recordingOwner: ComposerVoiceInputController?

    public enum State: Equatable, Sendable {
        case idle
        case requestingPermission
        case listening
        case serverListening
        case transcribing
    }

    /// The draft as dictation last composed it. Every composer showing the chat applies it, so one the navigation
    /// rebuilt mid-dictation keeps receiving it (TAL-1477).
    public struct DictatedDraft: Equatable, Sendable {
        public let text: String
        let revision: Int
    }

    public private(set) var state: State = .idle {
        // Every start and stop passes through here, so no exit path keeps the screen awake (TAL-970).
        // Talk mode holds the screen for its whole session instead (TAL-1474).
        didSet { screenHold.update(held: !isTalkCapture && (state == .listening || state == .serverListening)) }
    }
    public private(set) var dictatedDraft: DictatedDraft?
    public private(set) var errorMessage: String?
    private(set) var liveTranscript = ""
    /// The server's end of speech for the live stream's latest partial (TAL-3138).
    private var liveEndOfSpeechMilliseconds: Int?

    private let speechRecognizerFactory: (Locale) -> SFSpeechRecognizer?
    private let speechLocale: () -> Locale?
    private let audioEngineFactory: () -> AVAudioEngine
    private let microphonePermissionRequester: () async -> Bool
    private var speechRecognizer: SFSpeechRecognizer?
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var audioRecorder: AVAudioRecorder?
    private var recordingURL: URL?
    private var draftUpdateSession = ComposerVoiceDraftUpdateSession()
    private var suppressNextRecognitionError = false
    private var activatedAudioSessionForRecording = false
    private var audioTapInstalled = false
    /// Talk mode's capture: no draft, no screen hold, no audio session of its own, and it runs in the background.
    private var isTalkCapture = false
    /// Talk mode's open microphone while a reply plays, then the engine of the capture it was handed to (TAL-2857).
    private var talkMonitor: TalkInputMonitor?
    /// A monitor the starting capture takes over, holding the audio since the user talked over the reply.
    private var talkHandOff: TalkInputMonitor?
    /// The server clip a handed-over monitor writes while the turn is recorded.
    private var talkRecordingFile: AVAudioFile?
    /// A Talk turn's live transcription beside its clip (TAL-3137); `id` keeps a closed stream's late partial out.
    private var liveStream: (id: UUID, stream: LiveTranscriptionStream)?
    private var failureCategory: VoiceInputFailureLogCategory?
    /// The on-device engine's input level, written by its tap.
    private let inputLevel = OSAllocatedUnfairLock<Float>(initialState: 0)
    @ObservationIgnored private var transcriptionTask: Task<Void, Never>?
    private var activeTranscriptionID: UUID?
    private let screenHold = ComposerDictationScreenHold()
    private let logger = Logger.talariaVoiceInput

    @ObservationIgnored public var apiClient: APIClient?
    @ObservationIgnored public var providerPreference = ComposerSTTProviderPreference.defaultValue

    public init(
        speechRecognizerFactory: @escaping (Locale) -> SFSpeechRecognizer? = { SFSpeechRecognizer(locale: $0) },
        speechLocale: @escaping () -> Locale? = {
            ComposerSpeechLocaleResolver.resolve(
                current: .current,
                preferredLanguages: Locale.preferredLanguages,
                supported: SFSpeechRecognizer.supportedLocales()
            )
        },
        audioEngineFactory: @escaping () -> AVAudioEngine = { AVAudioEngine() },
        microphonePermissionRequester: @escaping () async -> Bool = { await ComposerVoiceMicrophonePermissionRequester.request() }
    ) {
        self.speechRecognizerFactory = speechRecognizerFactory
        self.speechLocale = speechLocale
        self.audioEngineFactory = audioEngineFactory
        self.microphonePermissionRequester = microphonePermissionRequester
    }

    deinit {
        // A controller released mid-dictation gives the screen back.
        Task { @MainActor [screenHold] in screenHold.update(held: false) }
    }

    public var isListening: Bool {
        state == .listening || state == .serverListening || state == .transcribing
    }

    public var isRequestingPermission: Bool {
        state == .requestingPermission
    }

    /// `selection` is the composer's selected UTF-16 range: dictation goes in there, over any selected text, and at the
    /// draft's end without one (TAL-2018).
    public func toggle(currentDraft: String, selection: NSRange? = nil) async {
        if isListening {
            stopKeepingTranscript()
        } else {
            await start(currentDraft: currentDraft, selection: selection)
        }
    }

    /// The text a composer showing `draft` puts in place for dictation's newest result, or nil when the draft is not
    /// dictation's own: an edit it did not make is never overwritten (TAL-2018).
    public func dictatedText(over draft: String) -> String? {
        guard let dictatedDraft, dictatedDraft.text != draft, draftUpdateSession.appliesResult(over: draft) else { return nil }
        return dictatedDraft.text
    }

    /// The composer's draft changed. An edit dictation did not make stops it; the words already written and the
    /// draft as the user left it stay (TAL-2018).
    public func draftDidChange(to draft: String) {
        guard !draftUpdateSession.draftChanged(to: draft), state != .idle else { return }
        stopBeforeSubmittingDraft()
    }

    public func stopKeepingTranscript() {
        suppressNextRecognitionError = true
        switch state {
        case .serverListening:
            stopServerRecordingAndTranscribe()
        case .transcribing:
            cancelServerTranscription()
            stopAcceptingDraftUpdates()
            stopAudio(cancelTask: true)
            state = .idle
        case .idle, .requestingPermission, .listening:
            stopAcceptingDraftUpdates()
            stopAudio(cancelTask: false)
            state = .idle
        }
    }

    public func stopBeforeSubmittingDraft() {
        suppressNextRecognitionError = true
        cancelServerTranscription()
        stopAcceptingDraftUpdates()
        discardServerRecording()
        stopAudio(cancelTask: true)
        state = .idle
    }

    /// The scene left the active state (Auto-Lock, Control Center, a call): capture stops, but the recognized text and
    /// the server clip stay. The clip waits for `resumeAfterInactiveScene()` to upload (TAL-970).
    public func suspendForInactiveScene() {
        // Talk mode keeps hearing the conversation with the phone locked or the app in the background.
        guard !isTalkCapture else { return }
        switch state {
        case .serverListening:
            guard finishServerCapture() != nil else { return stopKeepingTranscript() }
            state = .transcribing
        case .listening, .requestingPermission:
            stopKeepingTranscript()
        case .idle, .transcribing:
            break
        }
    }

    /// The scene is active again: a clip kept by `suspendForInactiveScene()` is transcribed into the draft.
    public func resumeAfterInactiveScene() {
        guard state == .transcribing, transcriptionTask == nil, let recordingURL else { return }
        transcribeServerRecording(at: recordingURL)
    }

    private func start(currentDraft: String, selection: NSRange?) async {
        guard state == .idle else { return }
        if let previous = Self.recordingOwner, previous !== self, previous.state != .transcribing {
            // Stop capture while keeping recognized text and finishing an existing server recording.
            previous.stopKeepingTranscript()
        }
        Self.recordingOwner = self

        logger.info("Voice input start requested")
        errorMessage = nil
        failureCategory = nil
        liveTranscript = ""
        liveEndOfSpeechMilliseconds = nil
        suppressNextRecognitionError = false
        cancelServerTranscription()
        discardServerRecording()
        draftUpdateSession.begin(baseDraft: currentDraft, selection: selection)
        state = .requestingPermission

        let canUseServer = apiClient != nil
        let canUseOnDevice = onDeviceSpeechRecognizerForRecording() != nil
        let providers = ComposerSTTProviderPolicy.orderedProviders(
            preference: providerPreference,
            serverConfigured: canUseServer,
            onDeviceSupported: canUseOnDevice
        )

        guard let provider = providers.first else {
            fail(
                unavailableMessage(
                    serverConfigured: canUseServer,
                    onDeviceSupported: canUseOnDevice
                ),
                logCategory: .speechUnavailable
            )
            return
        }

        await start(provider: provider)
    }

    private func start(provider: ComposerSTTProvider) async {
        switch provider {
        case .server:
            await startServerProvider()
        case .onDevice:
            await startOnDeviceProvider()
        }
    }

    private func startServerProvider() async {
        // Talk mode warms the engine once per conversation (TAL-3088); each of its turns would only repeat that.
        if let apiClient, !isTalkCapture {
            Task { await apiClient.warmTranscriptionIfSupported() }
        }
        let isMicrophonePermissionGranted = await requestMicrophonePermission()
        logger.info("Server voice input microphone permission completed granted=\(isMicrophonePermissionGranted, privacy: .public)")
        guard state == .requestingPermission else { return }
        guard isMicrophonePermissionGranted else {
            fail(
                String(localized: "Microphone access is disabled. Enable it in Settings to use voice input."),
                logCategory: .microphonePermission
            )
            return
        }

        guard mayStartCapture else {
            fail(
                ComposerVoiceInputError.appNotActive.localizedDescription,
                logCategory: .appNotActive
            )
            return
        }

        await openLiveTranscription()
        guard state == .requestingPermission else { return dropLiveStream() }

        do {
            try startServerRecording()
            state = .serverListening
        } catch {
            dropLiveStream()
            await fallbackOrFail(
                from: .server,
                message: error.localizedDescription,
                logCategory: Self.logCategory(for: error)
            )
        }
    }

    private func startOnDeviceProvider() async {
        guard let speechRecognizer = onDeviceSpeechRecognizerForRecording() else {
            await fallbackOrFail(
                from: .onDevice,
                message: String(localized: "On-device speech recognition is not available for the current locale."),
                logCategory: .speechUnavailable
            )
            return
        }

        let speechStatus = await Self.requestSpeechAuthorization()
        logger.info("Voice input speech authorization completed status=\(Self.logDescription(for: speechStatus), privacy: .public)")
        guard state == .requestingPermission else { return }
        guard speechStatus == .authorized else {
            await fallbackOrFail(
                from: .onDevice,
                message: Self.speechAuthorizationMessage(for: speechStatus),
                logCategory: .speechAuthorization
            )
            return
        }

        let isMicrophonePermissionGranted = await requestMicrophonePermission()
        logger.info("Voice input microphone permission completed granted=\(isMicrophonePermissionGranted, privacy: .public)")
        guard state == .requestingPermission else { return }
        guard isMicrophonePermissionGranted else {
            fail(
                String(localized: "Microphone access is disabled. Enable it in Settings to use voice input."),
                logCategory: .microphonePermission
            )
            return
        }

        guard mayStartCapture else {
            fail(
                ComposerVoiceInputError.appNotActive.localizedDescription,
                logCategory: .appNotActive
            )
            return
        }

        do {
            try startRecognition(speechRecognizer: speechRecognizer)
            state = .listening
        } catch {
            await fallbackOrFail(
                from: .onDevice,
                message: error.localizedDescription,
                logCategory: Self.logCategory(for: error)
            )
        }
    }

    private func fallbackOrFail(
        from failedProvider: ComposerSTTProvider,
        message: String,
        logCategory: VoiceInputFailureLogCategory
    ) async {
        let fallback = ComposerSTTProviderPolicy.fallbackProvider(
            after: failedProvider,
            preference: providerPreference,
            serverConfigured: apiClient != nil,
            onDeviceSupported: onDeviceSpeechRecognizerForRecording() != nil
        )

        guard let fallback else {
            fail(message, logCategory: logCategory)
            return
        }

        logger.info("Voice input falling back after \(String(describing: failedProvider), privacy: .public)")
        state = .requestingPermission
        await start(provider: fallback)
    }

    private func unavailableMessage(serverConfigured: Bool, onDeviceSupported: Bool) -> String {
        if providerPreference == .onDeviceOnly {
            return String(localized: "On-device speech recognition is not available for the current locale.")
        }

        if !serverConfigured && !onDeviceSupported {
            return String(localized: "Speech-to-text is not available right now.")
        }

        if !serverConfigured {
            return String(localized: "Server speech-to-text is not configured.")
        }

        return String(localized: "On-device speech recognition is not available for the current locale.")
    }

    // MARK: - Server STT

    /// Server First records until the user taps Stop, so the format has to stay small
    /// over long speech: mono AAC at 32 kbps is ~14 MB/hour, where the previous 16 kHz
    /// PCM WAV was ~115 MB/hour and crossed the server's upload limit in minutes.
    nonisolated static let serverRecordingBitRate = 32_000

    nonisolated static var serverRecordingSettings: [String: Any] {
        [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 16_000.0,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: serverRecordingBitRate
        ]
    }

    /// AAC at the microphone's own rate and channels, for a clip written from Talk mode's open microphone (TAL-2857):
    /// the file encodes the buffers as they come.
    nonisolated static func serverRecordingSettings(sampleRate: Double, channels: AVAudioChannelCount) -> [String: Any] {
        [AVFormatIDKey: Int(kAudioFormatMPEG4AAC), AVSampleRateKey: sampleRate, AVNumberOfChannelsKey: Int(channels)]
    }

    /// Built outside the main actor: the audio thread calls it. With `stream`, each buffer also goes to the live
    /// transcription as its PCM, in the order the clip gets it.
    nonisolated static func recordingSink(
        writingTo file: AVAudioFile,
        format: AVAudioFormat,
        streamingTo stream: LiveTranscriptionStream?
    ) -> (AVAudioPCMBuffer) -> Void {
        guard let stream else { return { buffer in try? file.write(from: buffer) } }
        guard let pcm = LiveTranscriptionPCM(from: format) else {
            stream.cancel()
            return { buffer in try? file.write(from: buffer) }
        }
        return { buffer in
            try? file.write(from: buffer)
            // A gap would garble the transcript, so a buffer that cannot convert ends the stream; the clip carries on.
            guard let data = pcm.convert(buffer) else { return stream.cancel() }
            if !data.isEmpty { stream.append(data) }
        }
    }

    /// Talk mode's Server STT transcribes each turn live when the server offers it (TAL-3137): words show while the user
    /// speaks and the transcript is ready when they stop. The clip still records, for any stream that fails.
    private func openLiveTranscription() async {
        guard isTalkCapture, let apiClient, await apiClient.transcriptionStreams(),
              state == .requestingPermission,
              let socket = try? await apiClient.openTranscriptionStream()
        else { return }
        guard state == .requestingPermission else { return socket.close() }
        attachLiveStream(socket)
    }

    private func attachLiveStream(_ socket: any TranscriptionStreamSocket) {
        dropLiveStream()
        let id = UUID()
        let stream = LiveTranscriptionStream(socket: socket) { [weak self] text, endOfSpeech in
            Task { @MainActor in self?.receiveLivePartial(text, endOfSpeech: endOfSpeech, from: id) }
        }
        liveStream = (id, stream)
    }

    private func receiveLivePartial(_ text: String, endOfSpeech: Int?, from id: UUID) {
        guard liveStream?.id == id, isTalkCapture, state == .serverListening else { return }
        liveTranscript = text
        liveEndOfSpeechMilliseconds = endOfSpeech
    }

    /// Closes any live transcription, which cancels its server session.
    private func dropLiveStream() {
        liveStream?.stream.cancel()
        liveStream = nil
    }

    /// Client upload ceiling. The server's default multipart limit is 20 MiB
    /// (`TALARIA_WEB_MAX_UPLOAD_MB`) and rejects a larger `Content-Length` with 413,
    /// so leave room for the multipart envelope. A recording above this is never read
    /// into memory or uploaded; it goes to the on-device fallback instead.
    nonisolated static let maximumServerUploadBytes = PendingAttachment.maximumUploadBytes - 64 * 1_024

    /// `.m4a` so the extension the transcribe endpoint sees matches the AAC payload.
    nonisolated static func makeServerRecordingURL(uuid: UUID = UUID()) -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("talaria-composer-stt-\(uuid.uuidString)")
            .appendingPathExtension("m4a")
    }

    /// Dictation's own `.playAndRecord` session; Talk mode's capture records in the session Talk mode holds. Either
    /// way the input must be usable.
    private func activateRecordingSession() throws {
        #if os(iOS)
        let audioSession = AVAudioSession.sharedInstance()
        if !isTalkCapture {
            try audioSession.setCategory(
                ComposerVoiceAudioSessionConfiguration.category,
                mode: ComposerVoiceAudioSessionConfiguration.mode,
                options: ComposerVoiceAudioSessionConfiguration.options
            )
            try audioSession.setActive(true, options: .notifyOthersOnDeactivation)
            activatedAudioSessionForRecording = true
        }
        logger.info(
            "Voice input audio session active inputAvailable=\(audioSession.isInputAvailable, privacy: .public) sampleRate=\(audioSession.sampleRate, privacy: .public) inputChannels=\(audioSession.inputNumberOfChannels, privacy: .public)"
        )
        try ComposerVoiceInputStartPolicy.validateAudioSessionInput(
            isInputAvailable: audioSession.isInputAvailable,
            sampleRate: audioSession.sampleRate,
            inputNumberOfChannels: audioSession.inputNumberOfChannels
        )
        #endif
    }

    private func startServerRecording() throws {
        stopAudio(cancelTask: true)
        logger.info("Server voice input audio startup preparing")

        try activateRecordingSession()

        let recordingURL = Self.makeServerRecordingURL()
        if talkHandOff == nil, liveStream != nil {
            // The stream hears the microphone through a tap, which the recorder has none of.
            do {
                talkHandOff = try TalkInputMonitor(engine: audioEngineFactory(), level: inputLevel)
            } catch {
                logger.error("Server voice input live transcription microphone failed to open")
                dropLiveStream()
            }
        }
        if let monitor = talkHandOff {
            // The clip is written from the open microphone, starting with the words that interrupted the reply.
            let file = try AVAudioFile(
                forWriting: recordingURL,
                settings: Self.serverRecordingSettings(sampleRate: monitor.format.sampleRate, channels: monitor.format.channelCount),
                commonFormat: monitor.format.commonFormat,
                interleaved: monitor.format.isInterleaved
            )
            talkHandOff = nil
            talkMonitor = monitor
            talkRecordingFile = file
            monitor.handOff(to: Self.recordingSink(writingTo: file, format: monitor.format, streamingTo: liveStream?.stream))
            self.recordingURL = recordingURL
            ComposerAudioCaptureState.shared.setCapturing(true)
            logger.info("Server voice input recording continued from Talk mode's microphone")
            return
        }
        let recorder = try AVAudioRecorder(url: recordingURL, settings: Self.serverRecordingSettings)
        recorder.isMeteringEnabled = true
        recorder.prepareToRecord()
        guard recorder.record() else {
            try? FileManager.default.removeItem(at: recordingURL)
            throw ComposerVoiceInputError.audioRecorderStartFailed
        }

        self.recordingURL = recordingURL
        audioRecorder = recorder
        ComposerAudioCaptureState.shared.setCapturing(true)
        logger.info("Server voice input recording started")
    }

    private func stopServerRecordingAndTranscribe() {
        guard let recordingURL = finishServerCapture() else {
            discardServerRecording()
            stopAudio(cancelTask: true)
            state = .idle
            return
        }
        transcribeServerRecording(at: recordingURL)
    }

    /// Stops the server recorder and returns its finished clip, or nil when no server recording is running.
    private func finishServerCapture() -> URL? {
        guard state == .serverListening, let recordingURL else { return nil }
        if let recorder = audioRecorder, recorder.isRecording {
            recorder.stop()
        }
        audioRecorder = nil
        stopTalkMonitor()
        ComposerAudioCaptureState.shared.setCapturing(false)

        if activatedAudioSessionForRecording {
            #if os(iOS)
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            #endif
            activatedAudioSessionForRecording = false
        }
        return recordingURL
    }

    private func transcribeServerRecording(at recordingURL: URL) {
        state = .transcribing
        liveTranscript = ""

        let transcriptionID = UUID()
        activeTranscriptionID = transcriptionID
        transcriptionTask = Task { [weak self] in
            await self?.finishServerRecording(
                recordingURL: recordingURL,
                transcriptionID: transcriptionID
            )
        }
    }

    private func finishServerRecording(recordingURL: URL, transcriptionID: UUID) async {
        // The live stream has heard the whole turn; its final skips the upload. Without one, the clip goes up.
        let live = liveStream?.stream
        liveStream = nil
        if let live, let final = await live.finish(within: LiveTranscriptionStream.finalTimeout, clock: ContinuousClock()) {
            guard isActiveTranscription(transcriptionID), !Task.isCancelled else {
                cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
                return
            }
            logger.info("Server voice input transcribed live")
            return await applyServerTranscription(TranscribeResponse(streamFinal: final), recordingURL: recordingURL, transcriptionID: transcriptionID)
        }
        if live != nil { logger.info("Server voice input live transcription ended without a final; uploading the clip") }

        guard isActiveTranscription(transcriptionID), !Task.isCancelled else {
            cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
            return
        }

        guard let apiClient else {
            cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
            fail(
                String(localized: "Server speech-to-text is not configured."),
                logCategory: .speechUnavailable
            )
            return
        }

        let audioData: Data
        do {
            // Metadata first: an oversized clip must never be read into memory or sent,
            // and a file the recorder left unreadable must not become a bogus upload.
            let byteCount = try Self.recordedByteCount(at: recordingURL)
            guard byteCount <= Self.maximumServerUploadBytes else {
                logger.error("Server voice input recording exceeds upload ceiling bytes=\(byteCount, privacy: .public)")
                throw ComposerVoiceInputError.recordingTooLargeToUpload
            }
            audioData = try Data(contentsOf: recordingURL)
        } catch {
            guard isActiveTranscription(transcriptionID), !Task.isCancelled else {
                cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
                return
            }

            await fallbackFromServerFailure(
                recordingURL: recordingURL,
                transcriptionID: transcriptionID,
                message: error.localizedDescription
            )
            return
        }

        do {
            let response = try await apiClient.transcribeAudio(
                data: audioData,
                filename: recordingURL.lastPathComponent
            )

            guard isActiveTranscription(transcriptionID), !Task.isCancelled else {
                cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
                return
            }
            await applyServerTranscription(response, recordingURL: recordingURL, transcriptionID: transcriptionID)
        } catch {
            guard isActiveTranscription(transcriptionID), !Task.isCancelled else {
                cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
                return
            }

            await fallbackFromServerFailure(
                recordingURL: recordingURL,
                transcriptionID: transcriptionID,
                message: error.localizedDescription
            )
        }
    }

    /// The server's transcript of the turn, from the live stream or the upload: words go in, no speech ends without an
    /// on-device retry, and anything else falls back.
    private func applyServerTranscription(_ response: TranscribeResponse, recordingURL: URL, transcriptionID: UUID) async {
        if let transcript = response.transcript?.trimmingCharacters(in: .whitespacesAndNewlines),
           !transcript.isEmpty {
            applyRecognizedTranscript(transcript)
            stopAcceptingDraftUpdates()
            cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
            state = .idle
            suppressNextRecognitionError = false
            return
        }

        if response.noSpeech == true {
            // TAL-1609: the server heard no speech in the clip, so the on-device engine gets no retry.
            cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
            fail(String(localized: "Transcription returned no text."), logCategory: .noSpeech)
            return
        }

        let serverMessage = response.error ?? String(localized: "Transcription returned no text.")
        await fallbackFromServerFailure(
            recordingURL: recordingURL,
            transcriptionID: transcriptionID,
            message: serverMessage
        )
    }

    private func fallbackFromServerFailure(
        recordingURL: URL,
        transcriptionID: UUID,
        message: String
    ) async {
        guard ComposerSTTProviderPolicy.fallbackProvider(
            after: .server,
            preference: providerPreference,
            serverConfigured: apiClient != nil,
            onDeviceSupported: onDeviceSpeechRecognizerForRecording() != nil
        ) == .onDevice,
              let speechRecognizer = onDeviceSpeechRecognizerForRecording()
        else {
            cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
            fail(message, logCategory: .speechUnavailable)
            return
        }

        let speechStatus = await Self.requestSpeechAuthorization()
        guard isActiveTranscription(transcriptionID), !Task.isCancelled else {
            cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
            return
        }
        guard speechStatus == .authorized else {
            cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
            fail(Self.speechAuthorizationMessage(for: speechStatus), logCategory: .speechAuthorization)
            return
        }

        do {
            let transcript = try await recognizeRecordedFile(
                recordingURL,
                speechRecognizer: speechRecognizer
            )
            guard isActiveTranscription(transcriptionID), !Task.isCancelled else {
                cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
                return
            }

            liveTranscript = transcript
            guard !transcript.isEmpty else {
                cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
                fail(
                    String(localized: "Transcription returned no text."),
                    logCategory: .speechUnavailable
                )
                return
            }
            applyRecognizedTranscript(transcript)
            stopAcceptingDraftUpdates()
            cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
            state = .idle
            suppressNextRecognitionError = false
        } catch {
            guard isActiveTranscription(transcriptionID), !Task.isCancelled else {
                cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
                return
            }

            cleanupRecordingFile(recordingURL, transcriptionID: transcriptionID)
            fail(error.localizedDescription, logCategory: .speechUnavailable)
        }
    }

    private func recognizeRecordedFile(
        _ recordingURL: URL,
        speechRecognizer: SFSpeechRecognizer
    ) async throws -> String {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let request = SFSpeechURLRecognitionRequest(url: recordingURL)
                request.requiresOnDeviceRecognition = true
                request.shouldReportPartialResults = false

                let resumeBox = SpeechRecognitionContinuationBox()
                recognitionTask = speechRecognizer.recognitionTask(with: request) { [weak self] result, error in
                    Task { @MainActor in
                        guard let self, !resumeBox.didResume else { return }

                        if let error {
                            resumeBox.didResume = true
                            self.recognitionTask = nil
                            continuation.resume(throwing: error)
                            return
                        }

                        guard let result, result.isFinal else { return }
                        let transcript = result.bestTranscription.formattedString
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                        resumeBox.didResume = true
                        self.recognitionTask = nil
                        continuation.resume(returning: transcript)
                    }
                }
            }
        } onCancel: {
            Task { @MainActor in
                self.recognitionTask?.cancel()
                self.recognitionTask = nil
            }
        }
    }

    nonisolated static func recordedByteCount(at recordingURL: URL) throws -> Int {
        guard let byteCount = try recordingURL.resourceValues(forKeys: [.fileSizeKey]).fileSize else {
            throw ComposerVoiceInputError.recordingUnreadable
        }
        return byteCount
    }

    private func isActiveTranscription(_ transcriptionID: UUID) -> Bool {
        activeTranscriptionID == transcriptionID
    }

    private func cleanupRecordingFile(_ recordingURL: URL, transcriptionID: UUID) {
        try? FileManager.default.removeItem(at: recordingURL)
        if isActiveTranscription(transcriptionID) {
            self.recordingURL = nil
            activeTranscriptionID = nil
            transcriptionTask = nil
        }
    }

    private func startRecognition(speechRecognizer: SFSpeechRecognizer) throws {
        stopAudio(cancelTask: true)
        logger.info("Voice input audio startup preparing")

        guard mayStartCapture else {
            throw ComposerVoiceInputError.appNotActive
        }

        try activateRecordingSession()

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.requiresOnDeviceRecognition = true
        recognitionRequest = request

        if let monitor = talkHandOff {
            // Recognition hears the open microphone, starting with the words that interrupted the reply.
            talkHandOff = nil
            talkMonitor = monitor
            monitor.handOff(to: Self.recognitionSink(appendingTo: request))
            recognitionTask = speechRecognizer.recognitionTask(with: request) { [weak self] result, error in
                Task { @MainActor in
                    self?.handleRecognition(result: result, error: error)
                }
            }
            ComposerAudioCaptureState.shared.setCapturing(true)
            logger.info("Voice input continued from Talk mode's microphone")
            return
        }

        let audioEngine = audioEngineFactory()
        self.audioEngine = audioEngine
        try ComposerVoiceInputStartPolicy.validateAudioEngine(isRunning: audioEngine.isRunning)

        let inputNode = audioEngine.inputNode
        let recordingFormat = inputNode.outputFormat(forBus: 0)
        try ComposerVoiceInputPreflight.validate(recordingFormat: recordingFormat)
        logger.info(
            "Voice input installing audio tap sampleRate=\(recordingFormat.sampleRate, privacy: .public) channels=\(recordingFormat.channelCount, privacy: .public)"
        )
        inputNode.installTap(onBus: 0, bufferSize: 1_024, format: recordingFormat, block: Self.recognitionTap(appendingTo: request, level: inputLevel))
        audioTapInstalled = true
        logger.info("Voice input audio tap installed")

        audioEngine.prepare()

        recognitionTask = speechRecognizer.recognitionTask(with: request) { [weak self] result, error in
            Task { @MainActor in
                self?.handleRecognition(result: result, error: error)
            }
        }

        try audioEngine.start()
        ComposerAudioCaptureState.shared.setCapturing(true)
        logger.info("Voice input audio engine started")
    }

    /// Built outside the main actor: `AVAudioNodeTapBlock` is not `@Sendable`, so a block formed in this main-actor
    /// class would inherit its isolation and trap when the audio thread calls it.
    private nonisolated static func recognitionTap(
        appendingTo request: SFSpeechAudioBufferRecognitionRequest,
        level: OSAllocatedUnfairLock<Float>
    ) -> AVAudioNodeTapBlock {
        { [weak request] buffer, _ in
            request?.append(buffer)
            let normalized = AudioLevel.normalized(buffer: buffer)
            level.withLock { $0 = normalized }
        }
    }

    private nonisolated static func recognitionSink(
        appendingTo request: SFSpeechAudioBufferRecognitionRequest
    ) -> (AVAudioPCMBuffer) -> Void {
        { [weak request] buffer in request?.append(buffer) }
    }

    private func handleRecognition(result: SFSpeechRecognitionResult?, error: Error?) {
        if let result {
            applyRecognizedTranscript(result.bestTranscription.formattedString)
        }

        if let error {
            stopAcceptingDraftUpdates()
            stopAudio(cancelTask: false)
            state = .idle
            if suppressNextRecognitionError {
                suppressNextRecognitionError = false
                return
            }
            errorMessage = error.localizedDescription
        } else if result?.isFinal == true {
            stopAcceptingDraftUpdates()
            stopAudio(cancelTask: false)
            state = .idle
            suppressNextRecognitionError = false
        }
    }

    /// Recognized speech so far, from either engine, written into dictation's own span of the draft.
    func applyRecognizedTranscript(_ transcript: String) {
        liveTranscript = transcript
        if let composedDraft = draftUpdateSession.composedDraft(for: transcript) {
            dictatedDraft = DictatedDraft(text: composedDraft, revision: (dictatedDraft?.revision ?? 0) + 1)
        }
    }

    /// Dictation records only in the foreground; Talk mode's capture also records with the phone locked or the app in
    /// the background, under the declared audio background mode (TAL-1474).
    private var mayStartCapture: Bool { isTalkCapture || PlatformHooks.isApplicationActive() }

    #if DEBUG
    /// Stands in for a Talk mode capture that has started listening, for package tests without a microphone.
    func beginTalkListeningForTesting() {
        isTalkCapture = true
        state = .listening
    }

    var mayStartCaptureForTesting: Bool { mayStartCapture }

    /// Stands in for a recognizer that has started listening, for hosted tests without a microphone (TAL-1477).
    func beginListeningForTesting(currentDraft: String, selection: NSRange? = nil) {
        draftUpdateSession.begin(baseDraft: currentDraft, selection: selection)
        state = .listening
    }

    /// Stands in for a finished server recording, for package tests without a microphone (TAL-1609). Returns the
    /// transcription task so the test can await its outcome.
    func transcribeServerRecordingForTesting(
        currentDraft: String,
        selection: NSRange? = nil,
        recordingURL: URL
    ) -> Task<Void, Never>? {
        draftUpdateSession.begin(baseDraft: currentDraft, selection: selection)
        self.recordingURL = recordingURL
        transcribeServerRecording(at: recordingURL)
        return transcriptionTask
    }

    /// Stands in for a server recording in progress, for package tests without a microphone (TAL-970).
    func beginServerListeningForTesting(currentDraft: String, selection: NSRange? = nil, recordingURL: URL) {
        draftUpdateSession.begin(baseDraft: currentDraft, selection: selection)
        self.recordingURL = recordingURL
        state = .serverListening
    }

    /// Stands in for a Talk turn recording its clip while it streams to the server (TAL-3137), for package tests without
    /// a microphone.
    func beginTalkServerStreamingForTesting(recordingURL: URL, socket: any TranscriptionStreamSocket) {
        isTalkCapture = true
        self.recordingURL = recordingURL
        attachLiveStream(socket)
        state = .serverListening
    }

    /// The server transcription in flight, so a test can await its outcome.
    var transcriptionTaskForTesting: Task<Void, Never>? { transcriptionTask }
    #endif

    private func stopAcceptingDraftUpdates() {
        draftUpdateSession.stopAcceptingUpdates()
    }

    private func stopAudio(cancelTask: Bool) {
        if Self.recordingOwner == nil || Self.recordingOwner === self {
            ComposerAudioCaptureState.shared.setCapturing(false)
        }

        if let recorder = audioRecorder, recorder.isRecording {
            recorder.stop()
        }
        audioRecorder = nil

        if let audioEngine {
            if audioEngine.isRunning {
                audioEngine.stop()
                logger.info("Voice input audio engine stopped")
            }

            if audioTapInstalled {
                audioEngine.inputNode.removeTap(onBus: 0)
                audioTapInstalled = false
                logger.info("Voice input audio tap removed")
            }

            audioEngine.reset()
        }
        audioEngine = nil
        stopTalkMonitor()
        inputLevel.withLock { $0 = 0 }

        recognitionRequest?.endAudio()

        if cancelTask {
            recognitionTask?.cancel()
        }

        recognitionTask = nil
        recognitionRequest = nil

        if activatedAudioSessionForRecording {
            #if os(iOS)
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            #endif
            activatedAudioSessionForRecording = false
            logger.info("Voice input audio session deactivated")
        }
    }

    /// Closes Talk mode's microphone and the clip it writes, which finishes the file.
    private func stopTalkMonitor() {
        talkMonitor?.stop()
        talkMonitor = nil
        talkRecordingFile?.close()
        talkRecordingFile = nil
    }

    private func discardServerRecording() {
        dropLiveStream()
        if let recorder = audioRecorder, recorder.isRecording {
            recorder.stop()
        }
        audioRecorder = nil

        if let recordingURL {
            try? FileManager.default.removeItem(at: recordingURL)
            self.recordingURL = nil
        }
    }

    private func cancelServerTranscription() {
        dropLiveStream()
        transcriptionTask?.cancel()
        transcriptionTask = nil
        activeTranscriptionID = nil
        if let recordingURL {
            try? FileManager.default.removeItem(at: recordingURL)
            self.recordingURL = nil
        }
    }

    private func onDeviceSpeechRecognizerForRecording() -> SFSpeechRecognizer? {
        if let speechRecognizer {
            return speechRecognizer.supportsOnDeviceRecognition ? speechRecognizer : nil
        }

        guard let locale = speechLocale() else {
            return nil
        }
        let speechRecognizer = speechRecognizerFactory(locale)
        guard speechRecognizer?.supportsOnDeviceRecognition == true else {
            return nil
        }
        self.speechRecognizer = speechRecognizer
        return speechRecognizer
    }

    private func fail(_ message: String, logCategory: VoiceInputFailureLogCategory) {
        logger.error("Voice input failed category=\(logCategory.rawValue, privacy: .public)")
        failureCategory = logCategory
        suppressNextRecognitionError = false
        stopAcceptingDraftUpdates()
        cancelServerTranscription()
        discardServerRecording()
        stopAudio(cancelTask: true)
        state = .idle
        errorMessage = message
    }

    nonisolated static func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { continuation in
            // `@Sendable`: the handler runs on an arbitrary queue, and this class's main-actor isolation would trap there.
            SFSpeechRecognizer.requestAuthorization { @Sendable status in
                continuation.resume(returning: status)
            }
        }
    }

    private func requestMicrophonePermission() async -> Bool {
        await microphonePermissionRequester()
    }

    static func speechAuthorizationMessage(for status: SFSpeechRecognizerAuthorizationStatus) -> String {
        switch status {
        case .denied:
            return String(localized: "Speech recognition is disabled. Enable it in Settings to use voice input.")
        case .restricted:
            return String(localized: "Speech recognition is restricted on this device.")
        case .notDetermined:
            return String(localized: "Speech recognition permission was not granted.")
        case .authorized:
            return ""
        @unknown default:
            return String(localized: "Speech recognition is not available right now.")
        }
    }

    private static func logDescription(for status: SFSpeechRecognizerAuthorizationStatus) -> String {
        switch status {
        case .denied:
            return "denied"
        case .restricted:
            return "restricted"
        case .notDetermined:
            return "notDetermined"
        case .authorized:
            return "authorized"
        @unknown default:
            return "unknown"
        }
    }

    private static func logCategory(for error: Error) -> VoiceInputFailureLogCategory {
        guard let voiceError = error as? ComposerVoiceInputError else {
            return .audioStartup
        }

        switch voiceError {
        case .noAudioInput:
            return .noAudioInput
        case .invalidInputFormat:
            return .invalidInputFormat
        case .appNotActive:
            return .appNotActive
        case .audioEngineAlreadyRunning, .audioRecorderStartFailed:
            return .audioEngineAlreadyRunning
        case .recordingTooLargeToUpload, .recordingUnreadable:
            return .speechUnavailable
        }
    }
}

// MARK: - Talk mode

/// Talk mode hears each spoken turn through dictation's engines, in the order the composer's speech-to-text setting
/// picks (TAL-1474). Its capture writes no draft, holds no screen, keeps running in the background, and records in the
/// audio session Talk mode holds for the whole conversation.
extension ComposerVoiceInputController: TalkRecognizing {
    public func startTalkCapture(replaying: Duration?) async throws {
        let monitor = talkMonitor
        talkMonitor = nil
        if let monitor, let replaying {
            monitor.hold(last: replaying)
            talkHandOff = monitor
        } else {
            monitor?.stop()
        }
        if isTalkCapture || state != .idle { stopBeforeSubmittingDraft() }
        isTalkCapture = true
        await start(currentDraft: "", selection: nil)
        // An engine that could not take the microphone over leaves it closed.
        talkHandOff?.stop()
        talkHandOff = nil
        guard state == .listening || state == .serverListening else {
            let message = errorMessage ?? String(localized: "Speech-to-text is not available right now.")
            let category = failureCategory
            cancelTalkCapture()
            if category == .microphonePermission || category == .speechAuthorization {
                throw TalkCaptureError.permissionDenied(message)
            }
            throw TalkCaptureError.unavailable(message)
        }
    }

    public func startTalkMonitor() throws {
        stopTalkMonitor()
        guard !isTalkCapture, state == .idle else { throw TalkCaptureError.unavailable(String(localized: "Speech-to-text is not available right now.")) }
        // Talk mode's own voice-chat session is already active.
        do {
            talkMonitor = try TalkInputMonitor(engine: audioEngineFactory(), level: inputLevel)
        } catch {
            logger.error("Talk mode barge-in microphone failed to open")
            throw TalkCaptureError.unavailable(error.localizedDescription)
        }
    }

    public var talkTranscript: String { liveTranscript }

    public var talkEndOfSpeechMilliseconds: Int? { liveEndOfSpeechMilliseconds }

    public var talkInputLevel: Double {
        switch state {
        case .serverListening:
            // A clip written from Talk mode's open microphone has no recorder to meter.
            guard let audioRecorder else { return talkMonitor == nil ? 0 : Double(inputLevel.withLock { $0 }) }
            guard audioRecorder.isRecording else { return 0 }
            audioRecorder.updateMeters()
            return Double(AudioLevel.normalized(decibels: audioRecorder.averagePower(forChannel: 0)))
        case .listening:
            return Double(inputLevel.withLock { $0 })
        case .idle:
            return talkMonitor == nil ? 0 : Double(inputLevel.withLock { $0 })
        case .requestingPermission, .transcribing:
            return 0
        }
    }

    public var talkCaptureHasStopped: Bool { isTalkCapture && state == .idle }

    public var talkCaptureFailure: String? { errorMessage }

    /// Stops listening and returns the turn's words: the recognized text on the device, or the server's transcription
    /// of the clip (with dictation's on-device fallback) once it returns.
    public func finishTalkCapture() async -> String {
        guard isTalkCapture else { return "" }
        if state == .serverListening || state == .listening { stopKeepingTranscript() }
        await transcriptionTask?.value
        guard isTalkCapture else { return "" }
        let text = liveTranscript
        isTalkCapture = false
        return text
    }

    public func cancelTalkCapture() {
        stopTalkMonitor()
        guard isTalkCapture else { return }
        stopBeforeSubmittingDraft()
        liveTranscript = ""
        isTalkCapture = false
    }
}

private final class SpeechRecognitionContinuationBox {
    var didResume = false
}

public enum ComposerVoiceMicrophonePermissionRequester {
    public static func request() async -> Bool {
        await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { isGranted in
                continuation.resume(returning: isGranted)
            }
        }
    }
}

#if os(iOS)
enum ComposerVoiceAudioSessionConfiguration {
    static let category = AVAudioSession.Category.playAndRecord
    static let mode = AVAudioSession.Mode.measurement
    static let options: AVAudioSession.CategoryOptions = [.mixWithOthers, .allowBluetoothHFP]
}
#endif

enum ComposerVoiceInputError: LocalizedError {
    case noAudioInput
    case invalidInputFormat
    case appNotActive
    case audioEngineAlreadyRunning
    case audioRecorderStartFailed
    case recordingTooLargeToUpload
    case recordingUnreadable

    var errorDescription: String? {
        switch self {
        case .noAudioInput:
            return String(localized: "No microphone input is available. Check the Simulator or device microphone settings.")
        case .invalidInputFormat:
            return String(localized: "Voice input is not available because the microphone input format is invalid.")
        case .appNotActive:
            return String(localized: "Voice input can start only while Talaria is active.")
        case .audioEngineAlreadyRunning:
            return String(localized: "Voice input is already preparing the microphone. Try again in a moment.")
        case .audioRecorderStartFailed:
            return String(localized: "Voice input could not start recording. Try again in a moment.")
        case .recordingTooLargeToUpload:
            return String(localized: "That recording is too long to send to the server.")
        case .recordingUnreadable:
            return String(localized: "Couldn't read the finished recording. Try again.")
        }
    }
}

enum VoiceInputFailureLogCategory: String {
    case speechUnavailable
    case noSpeech
    case speechAuthorization
    case microphonePermission
    case appNotActive
    case noAudioInput
    case invalidInputFormat
    case audioEngineAlreadyRunning
    case audioStartup
}

enum ComposerVoiceInputStartPolicy {
    static func validateAudioSessionInput(
        isInputAvailable: Bool,
        sampleRate: Double,
        inputNumberOfChannels: Int
    ) throws {
        guard isInputAvailable else {
            throw ComposerVoiceInputError.noAudioInput
        }

        try ComposerVoiceInputPreflight.validate(
            sampleRate: sampleRate,
            channelCount: UInt32(max(inputNumberOfChannels, 0))
        )
    }

    static func validateAudioEngine(isRunning: Bool) throws {
        guard !isRunning else {
            throw ComposerVoiceInputError.audioEngineAlreadyRunning
        }
    }
}

enum ComposerVoiceInputPreflight {
    static let validSampleRateRange: ClosedRange<Double> = 8_000...192_000
    static let validChannelCountRange: ClosedRange<UInt32> = 1...16

    static func validate(sampleRate: Double, channelCount: UInt32) throws {
        guard sampleRate.isFinite,
              validSampleRateRange.contains(sampleRate),
              validChannelCountRange.contains(channelCount)
        else {
            throw ComposerVoiceInputError.invalidInputFormat
        }
    }

    static func validate(recordingFormat: AVAudioFormat) throws {
        try validate(
            sampleRate: recordingFormat.sampleRate,
            channelCount: recordingFormat.channelCount
        )
    }
}

enum ComposerVoiceDraftComposer {
    /// The draft with the trimmed transcript between `prefix` and `suffix`, one space at each join that needs one
    /// (TAL-2018). A blank transcript changes nothing yet, so a selection stays until words arrive.
    static func composedDraft(prefix: Substring, suffix: Substring, transcript: String) -> String? {
        let transcript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !transcript.isEmpty else { return nil }

        let isSpace = { (character: Character) in character.isWhitespace && !character.isNewline }
        let before = prefix[..<(prefix.lastIndex { !isSpace($0) }.map(prefix.index(after:)) ?? prefix.startIndex)]
        let after = suffix.drop(while: isSpace)
        let leading = before.last.map { $0.isNewline ? "" : " " } ?? ""
        let trailing = after.first.map { $0.isNewline || closingPunctuation.contains($0) ? "" : " " } ?? ""
        return String(before) + leading + transcript + trailing + String(after)
    }

    private static let closingPunctuation: Set<Character> = [".", ",", ";", ":", "!", "?", ")", "]", "}"]
}

/// Holds the screen for dictation through `PlatformHooks.holdScreenForDictation` (TAL-970). Each controller holds at
/// most once, and the hook hears only the first hold and the last release, however many composers dictate.
@MainActor
final class ComposerDictationScreenHold {
    private static var holders = 0
    private var isHeld = false

    func update(held: Bool) {
        guard held != isHeld else { return }
        isHeld = held
        Self.holders += held ? 1 : -1
        if Self.holders == (held ? 1 : 0) {
            PlatformHooks.holdScreenForDictation(held)
        }
    }
}

/// Dictation's own span of the draft (TAL-2018): it starts at the caret, or replaces the selection, and each result
/// rewrites only that span. Any edit dictation did not make ends the session's writes.
struct ComposerVoiceDraftUpdateSession {
    private var prefix: Substring = ""
    private var suffix: Substring = ""
    private var acceptsUpdates = false
    /// The draft as dictation last wrote it, or as it began; nil once another edit changed it.
    private var ownedDraft: String?
    /// Drafts dictation composed since the composer last reported one, oldest first: another partial can arrive
    /// before the composer reports the one it applied.
    private var unreportedDrafts: [String] = []

    /// `selection` is the composer's selected UTF-16 range; without one, or with one the draft cannot hold, dictation
    /// goes at the end.
    mutating func begin(baseDraft: String, selection: NSRange? = nil) {
        let insertion = selection.flatMap { Range($0, in: baseDraft) } ?? baseDraft.endIndex..<baseDraft.endIndex
        prefix = baseDraft[..<insertion.lowerBound]
        suffix = baseDraft[insertion.upperBound...]
        acceptsUpdates = true
        ownedDraft = baseDraft
        unreportedDrafts = []
    }

    mutating func stopAcceptingUpdates() {
        acceptsUpdates = false
    }

    mutating func composedDraft(for transcript: String) -> String? {
        guard acceptsUpdates, ownedDraft != nil,
              let composed = ComposerVoiceDraftComposer.composedDraft(prefix: prefix, suffix: suffix, transcript: transcript)
        else { return nil }
        unreportedDrafts.append(composed)
        return composed
    }

    /// Whether the composer showing `draft` takes dictation's newest result: only while the draft is dictation's own.
    func appliesResult(over draft: String) -> Bool {
        ownedDraft == draft
    }

    /// The composer's draft changed. Returns false when the change was not dictation's, which ends its writes.
    mutating func draftChanged(to draft: String) -> Bool {
        guard draft != ownedDraft else { return true }
        if let reported = unreportedDrafts.lastIndex(of: draft) {
            ownedDraft = draft
            unreportedDrafts.removeFirst(reported + 1)
            return true
        }
        ownedDraft = nil
        unreportedDrafts = []
        acceptsUpdates = false
        return false
    }
}

private extension Logger {
    static let talariaVoiceInput = Logger(
        subsystem: Bundle.main.bundleIdentifier ?? "Talaria",
        category: "VoiceInput"
    )
}
