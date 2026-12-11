import Foundation
import Observation

/// One hands-free conversation in a chat (TAL-1474): it listens until the speaker pauses for the Agent's end-of-speech
/// time, sends the words as a spoken turn, speaks the reply from the server's speech stream as it arrives, and listens
/// again. Every entry (the composer's Talk button, the "Talk to Talaria" App Shortcut, the Action Button) drives this
/// controller; its two presentations, the full screen and the composer strip, only render it.
@MainActor
@Observable
public final class TalkModeController {
    public private(set) var isActive = false
    public private(set) var state: TalkModeState = .listening {
        didSet { if state != oldValue { showActivity() } }
    }
    /// The microphone is off (TAL-3135). A reply being prepared or spoken carries on, so `state` shows Thinking or
    /// Speaking until it ends and Muted where it would listen; the Mute controls read this.
    public private(set) var isMuted = false {
        didSet { if isMuted != oldValue { showActivity() } }
    }
    /// Listening hears a voice now, so the ring and the meter swell.
    public private(set) var isVoiced = false
    /// The live recognized text while listening, the sent question while thinking, the reply while speaking.
    public private(set) var caption = ""
    /// The sent question shows dimmed while the reply is pending.
    public private(set) var captionIsDimmed = false
    /// An approval or a clarification waits in the chat: listening pauses and the chat shows its prompt.
    public private(set) var isPausedForAttention = false
    public private(set) var size: TalkModeSize
    /// Talk's full screen is wanted.
    public var showsFullScreen: Bool { isActive && size == .full && !isPausedForAttention }
    /// The chat showing the full screen sets this for as long as it is on screen, its fades included, so the window's
    /// other bar items step aside exactly that long and the bar has one owner (TAL-2919).
    public var fullScreenIsOnScreen = false
    public private(set) var endReason: TalkModeEndReason?
    /// Why Talk mode now speaks with the device voice, once per condition each session (TAL-3086).
    public private(set) var notice: TalkModeNotice?
    /// The chat the session belongs to, so only that chat presents it.
    public private(set) var conversationID: ObjectIdentifier?

    /// The audio level the ring and the meter follow, 0 to 1: the microphone while listening, playback while speaking.
    /// Read each frame by the views; not observed.
    public var level: Double {
        switch state {
        case .listening: min(1, max(0, recognizer?.talkInputLevel ?? 0))
        case .speaking: Double(min(1, max(0, (gapCheckinPlayer ?? activePlayer)?.level ?? 0)))
        case .thinking, .muted: 0
        }
    }

    /// Microphone level that counts as a voice in a quiet room; sustained noise raises it (`TalkListeningFloor`).
    static let voiceThreshold = 0.18
    /// How often listening reads the microphone and transcript, so a turn ends within this of its pause (TAL-3138).
    static let silenceTick: Duration = .milliseconds(25)
    /// How often the barge-in microphone's level is read while a reply is prepared and played (TAL-2857).
    static let bargeInTick: Duration = .milliseconds(20)
    static var playbackFailure: String { String(localized: "Talk mode couldn't play the reply.") }
    /// Captures in a row that may stop on their own with nothing heard before Talk mode gives up on the microphone.
    static let silentCaptureStopLimit = 3

    @ObservationIgnored private weak var conversation: (any TalkConversation)?
    @ObservationIgnored private var recognizer: (any TalkRecognizing)?
    @ObservationIgnored private let audioSession: any TalkAudioSessionControlling
    @ObservationIgnored private let thinkingTone: any TalkThinkingTonePlaying
    @ObservationIgnored private let holdScreen: @MainActor (Bool) -> Void
    @ObservationIgnored private let makeStreamPlayer: @MainActor (TalkAudioFormat) -> any TalkStreamingAudioPlaying
    @ObservationIgnored private let makeDataPlayer: @MainActor (Data) throws -> any ListenAudioPlaying
    @ObservationIgnored private let clock: any Clock<Duration>
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let makeEventStream: @MainActor () -> any SessionEventStreaming

    @ObservationIgnored private var timing = TalkTiming.agentDefaults
    /// Bumped by every transition, so a callback from an earlier step changes nothing.
    @ObservationIgnored private var generation = 0
    /// App Lock's background deadline (TAL-1470): once it passes, the locked phone may no longer listen or send.
    @ObservationIgnored private let locksBackgroundWork: @MainActor () -> Bool
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var speechFeed: Task<Void, Never>?
    @ObservationIgnored private var checkinFeed: Task<Void, Never>?
    @ObservationIgnored private var checkinURL: URL?
    @ObservationIgnored private var checkinTask: Task<Void, Never>?
    @ObservationIgnored private var checkinID: UUID?
    @ObservationIgnored private var checkinResume: TalkModeState?
    @ObservationIgnored private var checkinPreviousCaption = ""
    @ObservationIgnored private var checkinReplyText: String?
    @ObservationIgnored private var gapCheckinPlayer: (any ListenAudioPlaying)?
    @ObservationIgnored private var wakeups: [(streamID: String, turnID: String)] = []
    @ObservationIgnored private var seenWakeups: Set<String> = []
    @ObservationIgnored private var heardSpeech = false
    /// The room listening hears, kept across the session's turns, and time on its clock in silence ticks (TAL-3088).
    @ObservationIgnored private var listeningFloor = TalkListeningFloor(voiceLevel: voiceThreshold)
    @ObservationIgnored private var listeningTime = Duration.zero
    @ObservationIgnored private var activePlayer: (any ListenAudioPlaying)?
    /// From the send until the reply has played, the open microphone listens for the user talking over it (TAL-2857).
    @ObservationIgnored private var bargeInWatch: Task<Void, Never>?
    @ObservationIgnored private var bargeInDetector: TalkBargeInDetector?
    /// Time on the barge-in watch's clock, counted in its ticks.
    @ObservationIgnored private var bargeInTime = Duration.zero
    @ObservationIgnored private var mutedByInterruption = false
    /// The interruption or lost route that took the audio session, until listening activates it again: nothing the
    /// user did not ask for plays meanwhile, muted or not (TAL-3135).
    @ObservationIgnored private var suspendedBy: TalkAudioEvent?
    /// The provider refused the server's voice for good this session, so `POST /api/tts` is not tried again (TAL-3086).
    @ObservationIgnored private var voiceRefused = false
    @ObservationIgnored private var noticedFailures: Set<TalkVoiceFailure> = []
    @ObservationIgnored private var noticeCount = 0
    /// The turn whose reply the speech stream plays, and whether the server cut it off mid-reply, and why when
    /// `speech_failed` said (TAL-3086).
    @ObservationIgnored private var streamedTurn: (id: String, cutOff: Bool, failure: TalkVoiceFailure?)?
    @ObservationIgnored private var spokeAttentionNotice = false
    /// What the pause for an approval or a clarification says; CarPlay's asks to finish on the iPhone (TAL-2269).
    @ObservationIgnored private var attentionNotice = TalkModeController.chatAttentionNotice
    static var chatAttentionNotice: String { String(localized: "Talaria needs your answer in the chat.") }

    public init(
        audioSession: any TalkAudioSessionControlling,
        thinkingTone: any TalkThinkingTonePlaying,
        holdScreen: @escaping @MainActor (Bool) -> Void,
        makeStreamPlayer: @escaping @MainActor (TalkAudioFormat) -> any TalkStreamingAudioPlaying,
        makeDataPlayer: @escaping @MainActor (Data) throws -> any ListenAudioPlaying,
        clock: any Clock<Duration> = ContinuousClock(),
        defaults: UserDefaults = .standard,
        locksBackgroundWork: @escaping @MainActor () -> Bool = { false },
        makeEventStream: @escaping @MainActor () -> any SessionEventStreaming = { SessionEventStreamClient() }
    ) {
        self.locksBackgroundWork = locksBackgroundWork
        self.makeEventStream = makeEventStream
        self.audioSession = audioSession
        self.thinkingTone = thinkingTone
        self.holdScreen = holdScreen
        self.makeStreamPlayer = makeStreamPlayer
        self.makeDataPlayer = makeDataPlayer
        self.clock = clock
        self.defaults = defaults
        size = defaults.string(forKey: TalkModeSize.storageKey).flatMap(TalkModeSize.init) ?? .full
    }

    // MARK: - Entry and exit

    /// Starts a session in `conversation`, in the size used last. A running session elsewhere ends first.
    /// `attentionNotice` replaces what the pause for an approval or a clarification says.
    public func start(in conversation: any TalkConversation, recognizer: any TalkRecognizing, attentionNotice: String? = nil) {
        if isActive { end(.ended) }
        self.attentionNotice = attentionNotice ?? Self.chatAttentionNotice
        self.conversation = conversation
        self.recognizer = recognizer
        conversationID = ObjectIdentifier(conversation)
        endReason = nil
        isActive = true
        isPausedForAttention = false
        spokeAttentionNotice = false
        mutedByInterruption = false
        suspendedBy = nil
        voiceRefused = false
        noticedFailures = []
        notice = nil
        streamedTurn = nil
        listeningFloor = TalkListeningFloor(voiceLevel: Self.voiceThreshold)
        listeningTime = .zero
        size = defaults.string(forKey: TalkModeSize.storageKey).flatMap(TalkModeSize.init) ?? .full
        holdScreen(true)
        audioSession.onEvent = { [weak self] event in self?.handle(event) }
        do {
            try audioSession.activate()
        } catch {
            return end(.failed(error.localizedDescription))
        }
        let speech = conversation.talkSpeech
        Task { await speech.warmTranscription() }
        followCheckins(at: conversation.talkEventsURL)
        observeConversation()
        let generation = advance()
        work = Task { [weak self] in
            let timing = await speech.timing()
            guard let self, self.generation == generation else { return }
            self.timing = timing
            await self.listen(generation)
        }
        state = .listening
        showActivity()
    }

    /// Ends the session and releases recording, playback, the stream, the tone, the audio session and the screen.
    public func end(_ reason: TalkModeEndReason = .ended) {
        guard isActive else { return }
        _ = advance()
        followCheckins(at: nil)
        isActive = false
        isPausedForAttention = false
        isMuted = false
        endReason = reason
        conversation?.showTalkActivity(nil, muted: false)
        stopSpeaking()
        recognizer?.cancelTalkCapture()
        thinkingTone.stop()
        audioSession.onEvent = nil
        audioSession.restore()
        holdScreen(false)
        caption = ""
        captionIsDimmed = false
        isVoiced = false
        state = .listening
        recognizer = nil
        conversation = nil
        conversationID = nil
        wakeups.removeAll()
        seenWakeups.removeAll()
    }

    #if DEBUG
    /// Shows a state with no audio behind it, for visual references; Muted mutes unless `isMuted` says otherwise. A
    /// running session's step stops first, so nothing it does replaces the staged state.
    public func stage(_ state: TalkModeState, isMuted: Bool? = nil, isVoiced: Bool = false, caption: String = "",
                      captionIsDimmed: Bool = false) {
        _ = advance()
        self.state = state
        self.isMuted = isMuted ?? (state == .muted)
        self.isVoiced = isVoiced
        self.caption = caption
        self.captionIsDimmed = captionIsDimmed
    }
    #endif

    /// Switches between the full screen and the strip; the conversation carries on.
    public func setSize(_ size: TalkModeSize) {
        self.size = size
        defaults.set(size.rawValue, forKey: TalkModeSize.storageKey)
    }

    /// Mute turns off the microphone only: a reply being prepared or spoken plays to its end, then Talk mode shows Muted
    /// instead of listening (TAL-3135). Unmute listens again, or during a reply opens its barge-in microphone again.
    public func toggleMute() {
        guard isActive, !isPausedForAttention else { return }
        isMuted ? unmute() : muteMicrophone()
    }

    // MARK: - Listening

    /// `replaying` is how much of the barge-in microphone's audio, up to now, belongs to this turn.
    private func listen(_ generation: Int, silentStops: Int = 0, replaying: Duration? = nil) async {
        guard self.generation == generation, isActive, let recognizer, !endedByAppLock() else { return }
        disarmBargeIn()
        thinkingTone.stop()
        state = isMuted ? .muted : .listening
        caption = ""
        captionIsDimmed = false
        isVoiced = false
        heardSpeech = replaying != nil
        if !heardSpeech, playNextWakeup(checkCapture: false) { return }
        guard !isMuted else { return }
        do {
            try await recognizer.startTalkCapture(replaying: replaying)
        } catch let error as TalkCaptureError {
            guard self.generation == generation else { return }
            switch error {
            case .permissionDenied(let message): return end(.permissionDenied(message))
            case .unavailable(let message): return end(.failed(message))
            }
        } catch {
            guard self.generation == generation else { return }
            return end(.failed(error.localizedDescription))
        }
        guard self.generation == generation else { return recognizer.cancelTalkCapture() }
        // Replayed audio holds the interrupting words, so the turn has been heard even before any transcript arrives.
        await watchForEndOfSpeech(generation, silentStops: silentStops, heard: replaying != nil)
    }

    /// Counts quiet time after something was heard; a pause as long as the end-of-speech time ends the turn: the server's
    /// for the latest live partial (TAL-3138), else the session's.
    /// Capture that stops on its own (a recognition error or the engine's final result) sends what it heard at once, or
    /// listens again when it heard nothing; repeated silent stops end Talk mode with the error.
    private func watchForEndOfSpeech(_ generation: Int, silentStops: Int, heard: Bool) async {
        guard let recognizer else { return }
        var heard = heard
        var quiet = Duration.zero
        var lastText = ""
        var prepared = false
        while self.generation == generation, !Task.isCancelled {
            guard (try? await clock.sleep(for: Self.silenceTick)) != nil, self.generation == generation,
                  !endedByAppLock() else { return }
            let text = recognizer.talkTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
            listeningTime += Self.silenceTick
            let voiced = listeningFloor.hear(recognizer.talkInputLevel, at: listeningTime)
            if voiced || text != lastText {
                heard = heard || voiced || !text.isEmpty
                heardSpeech = heard
                // Server speech-to-text without a live stream has no words until the turn ends, so the voice itself counts.
                if !prepared, voiced || !text.isEmpty {
                    prepared = true
                    conversation?.prepareSpokenTurn()
                }
                quiet = .zero
            } else {
                quiet += Self.silenceTick
            }
            if !heard, playNextWakeup() { return }
            lastText = text
            if isVoiced != voiced { isVoiced = voiced }
            if caption != text { caption = text }
            let stopped = recognizer.talkCaptureHasStopped
            let endOfSpeech = Duration.milliseconds(recognizer.talkEndOfSpeechMilliseconds ?? timing.endOfSpeechMilliseconds)
            if heard, quiet >= endOfSpeech || stopped { break }
            if stopped { return await listenAfterSilentStop(generation, silentStops: silentStops + 1) }
        }
        guard self.generation == generation else { return }
        isVoiced = false
        let text = await recognizer.finishTalkCapture().trimmingCharacters(in: .whitespacesAndNewlines)
        guard self.generation == generation else { return }
        guard !text.isEmpty else {
            // A turn that failed to transcribe ends Talk mode with the error instead of vanishing unsent.
            if let failure = recognizer.talkCaptureFailure { return end(.failed(failure)) }
            return await listen(generation)
        }
        await send(text, generation)
    }

    /// Ends Talk mode once App Lock locks background work, so nobody at the locked phone takes a turn.
    private func endedByAppLock() -> Bool {
        guard locksBackgroundWork() else { return false }
        end(.failed(String(localized: "Unlock Talaria in the app first.")))
        return true
    }

    private func listenAfterSilentStop(_ generation: Int, silentStops: Int) async {
        guard let recognizer else { return }
        let failure = recognizer.talkCaptureFailure
        recognizer.cancelTalkCapture()
        guard silentStops < Self.silentCaptureStopLimit else {
            return end(.failed(failure ?? String(localized: "Speech-to-text is not available right now.")))
        }
        await listen(generation, silentStops: silentStops)
    }

    // MARK: - A turn

    /// A chat can announce the same wakeup again when its event stream reconnects.
    public func receiveSpokenWakeup(sessionID: String, streamID: String, turnID: String, in conversation: any TalkConversation) {
        guard isActive, conversationID == ObjectIdentifier(conversation), conversation.talkSessionID == sessionID,
              seenWakeups.insert(turnID).inserted else { return }
        wakeups.append((streamID, turnID))
        if checkinResume.map(Self.waitsForTheUser) == true || Self.waitsForTheUser(state) { stopCheckin() }
        _ = playNextWakeup()
    }

    @discardableResult
    private func playNextWakeup(checkCapture: Bool = true) -> Bool {
        guard isActive, Self.waitsForTheUser(state), suspendedBy == nil, !isPausedForAttention, !heardSpeech, !wakeups.isEmpty,
              let recognizer, let conversation, !endedByAppLock() else { return false }
        if checkCapture, !isMuted,
           listeningFloor.isVoice(recognizer.talkInputLevel) || !recognizer.talkTranscript.isEmpty { return false }
        let wakeup = wakeups.removeFirst()
        let generation = advance()
        recognizer.cancelTalkCapture()
        conversation.adoptSpokenWakeup(streamID: wakeup.streamID, turnID: wakeup.turnID)
        isVoiced = false
        state = .thinking
        caption = ""
        armBargeIn(generation)
        work = Task { [weak self] in await self?.speakReply(generation) }
        return true
    }

    private func send(_ text: String, _ generation: Int) async {
        guard let conversation, !endedByAppLock() else { return }
        stopCheckin()
        state = .thinking
        caption = text
        captionIsDimmed = true
        if timing.thinkingSound { thinkingTone.start() }
        armBargeIn(generation)
        let result = await conversation.sendSpokenTurn(text)
        guard self.generation == generation else { return }
        switch result {
        case .started:
            await speakReply(generation)
        case .voiceStopped:
            end(.stopPhrase)
        case .failed(let message):
            end(.failed(message))
        }
    }

    /// Speaks the reply from the server's stream as soon as its first part arrives. A provider that cannot stream
    /// speaks the finished reply through `POST /api/tts`, then the on-device voice; a server voice that failed speaks it
    /// on the device, as does a stream the server cut off mid-reply once what arrived has played (TAL-3086).
    private func speakReply(_ generation: Int) async {
        guard let conversation, let sessionID = conversation.talkSessionID, let turnID = conversation.talkTurnID else {
            return await listenAfterTurn(generation)
        }
        let stream = (try? await conversation.talkSpeech.openSpeechStream(sessionID: sessionID, turnID: turnID)) ?? .unsupported
        guard self.generation == generation else { return }
        switch stream {
        case .audio(let parts, let format):
            let player = makeStreamPlayer(format)
            streamedTurn = (turnID, false, nil)
            speechFeed = Task { [weak self] in
                var started = false
                do {
                    for try await part in parts {
                        guard let self, self.generation == generation else { return }
                        self.stopCheckin()
                        player.append(part)
                        if !started {
                            started = true
                            self.activePlayer = player
                            self.beginSpeaking(player, generation, streamed: true)
                        }
                    }
                } catch {
                    guard let self, self.generation == generation, !(error is CancellationError) else { return }
                    self.streamedTurn?.cutOff = true
                }
                guard let self, self.generation == generation else { return }
                player.finishInput()
                // The stream ended before any audio: nothing was spoken.
                if !started { await self.finishStreamedTurn(generation) }
            }
        case .unsupported:
            await speakFinishedReply(generation)
        case .failed(let failure):
            noteVoiceFailure(failure)
            await speakFinishedReply(generation, serverVoice: false)
        case .empty:
            await listenAfterTurn(generation)
        }
    }

    private func speakFinishedReply(_ generation: Int, serverVoice: Bool = true) async {
        guard await turnFinished(generation) else { return }
        // CarPlay and a locked phone have no chat screen syncing the transcript, so a wakeup's reply is read afresh.
        if Self.replyText(conversation) == nil {
            await conversation?.refreshTalkReply()
            guard self.generation == generation else { return }
        }
        guard let speech = conversation?.talkSpeech, let text = Self.replyText(conversation) else { return await listen(generation) }
        stopCheckin()
        let player = await readAloud(text, speech: speech, serverVoice: serverVoice)
        guard self.generation == generation else { return }
        guard let player else { return end(.failed(Self.playbackFailure)) }
        activePlayer = player
        beginSpeaking(player, generation)
    }

    private static func replyText(_ conversation: (any TalkConversation)?) -> String? {
        guard let text = conversation?.talkReplyText?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
        return text
    }

    /// `streamed`: the speech stream's player, whose reply may still finish on the device.
    private func beginSpeaking(_ player: any ListenAudioPlaying, _ generation: Int, streamed: Bool = false) {
        guard let conversation else { return }
        thinkingTone.stop()
        let started = conversation.playTalkAudio(player) { [weak self] in
            guard let self, self.generation == generation else { return }
            self.stopCheckin()
            self.activePlayer = nil
            let failed = player.didFail
            if streamed { Task { await self.finishStreamedTurn(generation, playerFailed: failed) }; return }
            guard !failed else { return self.end(.failed(Self.playbackFailure)) }
            Task { await self.listenAfterTurn(generation) }
        }
        guard started else { return end(.failed(Self.playbackFailure)) }
        bargeInDetector?.playbackStarted(at: bargeInTime)
        state = .speaking
        captionIsDimmed = false
        caption = conversation.talkReplyText ?? ""
    }

    /// The stream's audio has played. A stream the server cut off mid-reply finishes the reply on the device: the
    /// whole reply, since no sentence boundary says what the audio covered (TAL-3086).
    private func finishStreamedTurn(_ generation: Int, playerFailed: Bool = false) async {
        guard self.generation == generation else { return }
        let turn = streamedTurn
        streamedTurn = nil
        guard let turn, turn.cutOff else {
            if playerFailed { return end(.failed(Self.playbackFailure)) }
            return await listenAfterTurn(generation)
        }
        noteVoiceFailure(turn.failure ?? .failed)
        await speakFinishedReply(generation, serverVoice: false)
    }

    /// Remembers a permanent refusal and shows each condition's notice once a session (TAL-3086).
    private func noteVoiceFailure(_ failure: TalkVoiceFailure) {
        if failure.isPermanent { voiceRefused = true }
        guard noticedFailures.insert(failure).inserted else { return }
        noticeCount += 1
        notice = TalkModeNotice(id: noticeCount, text: failure.notice)
    }

    /// The next recording starts only once the reply has played and the turn has finished.
    private func listenAfterTurn(_ generation: Int) async {
        guard await turnFinished(generation) else { return }
        stopCheckin()
        thinkingTone.stop()
        await listen(generation)
    }

    /// Waits for the turn to end; a turn that failed ends Talk mode. False when this step no longer counts.
    private func turnFinished(_ generation: Int) async -> Bool {
        while self.generation == generation, conversation?.talkTurnIsRunning == true, !Task.isCancelled {
            guard (try? await clock.sleep(for: Self.silenceTick)) != nil else { return false }
        }
        guard self.generation == generation else { return false }
        if let failure = conversation?.talkTurnFailure {
            end(.failed(failure))
            return false
        }
        return true
    }

    // MARK: - Barge-in

    /// With `talk.barge_in` on, the microphone stays open from the send until the reply has played: it measures the
    /// room before playback, then speaking over the reply interrupts it. A microphone that cannot open leaves the turn
    /// as it was.
    private func armBargeIn(_ generation: Int) {
        guard let bargeIn = timing.bargeIn, !isMuted, bargeInWatch == nil, let recognizer else { return }
        do { try recognizer.startTalkMonitor() } catch { return }
        bargeInDetector = TalkBargeInDetector(bargeIn, voiceLevel: Self.voiceThreshold)
        bargeInTime = .zero
        bargeInWatch = Task { [weak self] in
            while let self, self.generation == generation, !Task.isCancelled {
                guard (try? await self.clock.sleep(for: Self.bargeInTick)) != nil, self.generation == generation,
                      !self.endedByAppLock(), let recognizer = self.recognizer else { return }
                self.bargeInTime += Self.bargeInTick
                let now = self.bargeInTime
                guard let onset = self.bargeInDetector?.sample(at: now, level: recognizer.talkInputLevel) else { continue }
                // The interrupting words began a tick before the reading that crossed the threshold.
                return self.interrupt(replaying: now - onset + Self.bargeInTick)
            }
        }
    }

    private func disarmBargeIn() {
        bargeInWatch?.cancel()
        bargeInWatch = nil
        bargeInDetector = nil
    }

    /// The user talked over the reply: its audio and speech stream stop, a turn still running stops through the
    /// composer's Stop, and the next turn listens on the open microphone from the interrupting words on.
    private func interrupt(replaying: Duration) {
        guard isActive, let conversation else { return }
        let turnIsRunning = checkinResume != .listening && conversation.talkTurnIsRunning
        let generation = advance()
        stopSpeaking()
        thinkingTone.stop()
        if turnIsRunning { conversation.stopTalkTurn() }
        state = .listening
        caption = ""
        captionIsDimmed = false
        work = Task { [weak self] in await self?.listen(generation, replaying: replaying) }
    }

    // MARK: - Mute, interruptions and attention

    /// The microphone closes, listening's and the barge-in watch's; the turn, its tone and its reply carry on.
    private func muteMicrophone() {
        isMuted = true
        disarmBargeIn()
        recognizer?.cancelTalkCapture()
        isVoiced = false
        heardSpeech = false
        if checkinResume == .listening { checkinResume = .muted }
        guard state == .listening else { return }
        _ = advance()
        showMuted()
    }

    private func unmute() {
        isMuted = false
        mutedByInterruption = false
        if checkinResume == .muted { checkinResume = .listening }
        guard state != .muted else { return resumeListening() }
        armBargeIn(generation)
        if state == .speaking { bargeInDetector?.playbackStarted(at: bargeInTime) }
    }

    /// An interruption or a lost route took the audio session: speech stops along with the microphone.
    private func stopForInterruption() {
        _ = advance()
        stopSpeaking()
        thinkingTone.stop()
        muteMicrophone()
        showMuted()
    }

    private func showMuted() {
        state = .muted
        caption = ""
        captionIsDimmed = false
    }

    /// An interruption or a lost route may have deactivated the audio session, and capture in an inactive session hears
    /// silence; one that cannot come back ends Talk mode with its error (TAL-3088).
    private func resumeListening() {
        do {
            try audioSession.activate()
        } catch {
            return end(.failed(error.localizedDescription))
        }
        suspendedBy = nil
        let generation = advance()
        work = Task { [weak self] in await self?.listen(generation) }
        state = .listening
        caption = ""
    }

    private func handle(_ event: TalkAudioEvent) {
        guard isActive else { return }
        switch event {
        case .interruptionBegan, .routeLost:
            suspendedBy = event
            guard state != .muted else { return }
            // A mute the user chose outlasts the interruption.
            mutedByInterruption = event == .interruptionBegan && !isMuted
            stopForInterruption()
        case .interruptionEnded(let shouldResume):
            guard state == .muted, suspendedBy == .interruptionBegan else { return }
            let unmutes = mutedByInterruption
            mutedByInterruption = false
            guard shouldResume, !isPausedForAttention else { return }
            // The session comes back either way; the user's own mute keeps the microphone off.
            if unmutes { isMuted = false }
            resumeListening()
        }
    }

    private func observeConversation() {
        guard isActive, let conversation else { return }
        withObservationTracking {
            _ = conversation.talkReplyText
            _ = conversation.talkNeedsAttention
            _ = conversation.talkEventsURL
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in self?.conversationChanged() }
        }
    }

    private func conversationChanged() {
        guard isActive, let conversation else { return }
        followCheckins(at: conversation.talkEventsURL)
        if checkinID != nil, let reply = conversation.talkReplyText, !reply.isEmpty, reply != checkinReplyText { stopCheckin() }
        if state == .speaking, checkinResume == nil, let reply = conversation.talkReplyText, reply != caption { caption = reply }
        if conversation.talkNeedsAttention != isPausedForAttention {
            conversation.talkNeedsAttention ? pauseForAttention() : resumeAfterAttention()
        }
        observeConversation()
    }

    /// The chat shows its prompt; listening and speech stop, and a short notice says why.
    private func pauseForAttention() {
        isPausedForAttention = true
        _ = advance()
        stopSpeaking()
        recognizer?.cancelTalkCapture()
        thinkingTone.stop()
        isVoiced = false
        guard !spokeAttentionNotice else { return }
        spokeAttentionNotice = true
        let generation = generation
        let notice = attentionNotice
        guard let speech = conversation?.talkSpeech else { return }
        work = Task { [weak self] in
            guard let audio = try? await speech.renderOnDevice(notice),
                  let self, self.generation == generation, self.isPausedForAttention,
                  let player = try? self.makeDataPlayer(audio) else { return }
            self.activePlayer = player
            _ = self.conversation?.playTalkAudio(player) { [weak self] in self?.activePlayer = nil }
        }
    }

    /// After the answer, listening resumes in the size it had, once the turn has finished. The rest of the reply shows
    /// in the chat unspoken: the speech stream starts again from the run's first sentence, which was already spoken.
    private func resumeAfterAttention() {
        isPausedForAttention = false
        spokeAttentionNotice = false
        guard state != .muted else { return }
        let generation = advance()
        stopSpeaking()
        if conversation?.talkTurnIsRunning == true {
            state = .thinking
            captionIsDimmed = true
            work = Task { [weak self] in await self?.listenAfterTurn(generation) }
        } else {
            work = Task { [weak self] in await self?.listen(generation) }
        }
    }

    // MARK: - Helpers

    /// The Live Activity follows every state while the session runs (TAL-2858); `end` removes it.
    private func showActivity() {
        guard isActive else { return }
        conversation?.showTalkActivity(state, muted: isMuted)
    }

    /// Talk mode waits for the user to speak, or would if the microphone were on.
    private static func waitsForTheUser(_ state: TalkModeState) -> Bool { state == .listening || state == .muted }

    /// Starts a new step: earlier callbacks and tasks stop counting.
    private func advance() -> Int {
        generation += 1
        disarmBargeIn()
        work?.cancel()
        work = nil
        speechFeed?.cancel()
        speechFeed = nil
        return generation
    }

    private func stopSpeaking() {
        stopCheckin()
        speechFeed?.cancel()
        speechFeed = nil
        if activePlayer != nil {
            activePlayer = nil
            conversation?.stopTalkAudio()
        }
    }

    private func followCheckins(at url: URL?) {
        guard url != checkinURL else { return }
        checkinFeed?.cancel()
        checkinFeed = nil
        checkinURL = url
        guard let url else { return }
        let client = makeEventStream()
        checkinFeed = Task { [weak self] in
            // The feed runs with no chat screen too, so CarPlay and a locked phone hear wakeups; the chat screen's
            // own announcement of the same turn is dropped by `receiveSpokenWakeup`. A run's announcement arrives
            // before its wakeup and attaches the chat to it first, so the turn reads as running until its reply is done.
            await SessionEventsMonitor.run(url: url, client: client, onChange: { change in
                guard case .changed(reason: "server_turn_started", _, _) = change, let conversation = self?.conversation else { return }
                await conversation.syncTalkRun(change)
            }, onSpokenTurn: { sessionID, streamID, turnID in
                guard let self, let conversation = self.conversation else { return }
                self.receiveSpokenWakeup(sessionID: sessionID, streamID: streamID, turnID: turnID, in: conversation)
            }, onTalkCheckin: { sessionID, text in
                self?.receiveCheckin(sessionID: sessionID, text: text)
            }, onSpeechFailed: { sessionID, turnID, failure in
                self?.receiveSpeechFailure(sessionID: sessionID, turnID: turnID, failure: failure)
            })
        }
    }

    private var canPlayCheckin: Bool {
        guard isActive, suspendedBy == nil, !isPausedForAttention, let recognizer else { return false }
        if state == .speaking {
            guard let stream = activePlayer as? any TalkStreamingAudioPlaying,
                  !stream.hasBufferedAudio, conversation?.talkTurnIsRunning == true else { return false }
        }
        if state == .listening, heardSpeech || !recognizer.talkTranscript.isEmpty { return false }
        // A heads-up written before tools run leaves the turn running with no reply audio, so a check-in still plays;
        // once the turn has finished, its reply is being prepared to speak.
        if state == .thinking, conversation?.talkTurnIsRunning != true { return false }
        // A muted microphone hears no one, so only an open one can hold a check-in back.
        return isMuted || !listeningFloor.isVoice(recognizer.talkInputLevel)
    }

    /// TAL-3085: the server cut a turn's speech stream off mid-reply. A permanent refusal also stops `POST /api/tts`
    /// for the rest of the session; the stream's own end finishes the reply on the device.
    func receiveSpeechFailure(sessionID: String, turnID: String, failure: TalkVoiceFailure) {
        guard isActive, conversation?.talkSessionID == sessionID else { return }
        if failure.isPermanent { voiceRefused = true }
        guard streamedTurn?.id == turnID else { return }
        streamedTurn?.cutOff = true
        streamedTurn?.failure = failure
    }

    func receiveCheckin(sessionID: String, text: String) {
        guard canPlayCheckin, checkinID == nil, !endedByAppLock(),
              let conversation, conversation.talkSessionID == sessionID else { return }
        let id = UUID()
        checkinID = id
        checkinReplyText = conversation.talkReplyText
        let speech = conversation.talkSpeech
        checkinTask = Task { [weak self] in
            guard let self else { return }
            let player = await self.readAloud(text, speech: speech)
            guard self.checkinID == id, !Task.isCancelled else { return }
            self.checkinTask = nil
            guard self.canPlayCheckin, let player else { self.stopCheckin(); return }
            self.playCheckin(player, text: text, id: id)
        }
    }

    private func playCheckin(_ player: any ListenAudioPlaying, text: String, id: UUID) {
        guard let conversation else { return }
        checkinResume = state
        checkinPreviousCaption = caption
        if Self.waitsForTheUser(state) {
            let roomLevel = recognizer?.talkInputLevel ?? 0
            _ = advance()
            recognizer?.cancelTalkCapture()
            armBargeIn(generation)
            _ = bargeInDetector?.sample(at: bargeInTime, level: roomLevel)
        }
        thinkingTone.stop()
        let liveReply = checkinResume == .speaking
        if liveReply {
            player.rate = activePlayer?.rate ?? 1
            gapCheckinPlayer = player
        } else {
            activePlayer = player
        }
        bargeInDetector?.playbackStarted(at: bargeInTime)
        state = .speaking
        caption = text
        captionIsDimmed = false
        let finish: @MainActor () -> Void = { [weak self] in
            guard let self, self.checkinID == id else { return }
            let shouldListen = self.checkinResume == .listening
            self.stopCheckin(stopAudio: false)
            if shouldListen { self.resumeListening() }
        }
        if liveReply {
            // Keep the conversation's streaming player and its queued reply under the existing Listen owner.
            player.onFinish = finish
            player.prepareToPlay()
            if !player.play() { finish() }
        } else if !conversation.playTalkAudio(player, onFinish: finish) { finish() }
    }

    private func stopCheckin(stopAudio: Bool = true) {
        guard checkinID != nil else { return }
        checkinTask?.cancel()
        checkinTask = nil
        checkinID = nil
        checkinReplyText = nil
        guard let resume = checkinResume else { return }
        checkinResume = nil
        if let clip = gapCheckinPlayer {
            gapCheckinPlayer = nil
            clip.onFinish = nil
            if stopAudio { clip.stop() }
        } else {
            if stopAudio { conversation?.stopTalkAudio() }
            activePlayer = nil
        }
        state = resume
        caption = checkinPreviousCaption
        captionIsDimmed = resume == .thinking
        if resume == .thinking, timing.thinkingSound { thinkingTone.start() }
    }

    /// `serverVoice` false speaks on the device without trying `POST /api/tts`, as does a provider that refused for good.
    private func readAloud(_ text: String, speech: any TalkSpeechProviding, serverVoice: Bool = true) async -> (any ListenAudioPlaying)? {
        let (script, served, failure) = await speech.readAloud(text, serverVoice: serverVoice && !voiceRefused)
        guard !Task.isCancelled else { return nil }
        if let failure { noteVoiceFailure(failure) }
        if let served, let player = try? makeDataPlayer(served) { return player }
        // Audio the player cannot decode falls back to the on-device voice, as Listen does.
        guard let device = try? await speech.renderOnDevice(script), !Task.isCancelled else { return nil }
        return try? makeDataPlayer(device)
    }
}
