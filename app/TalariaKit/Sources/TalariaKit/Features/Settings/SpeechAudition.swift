import Foundation
import Observation

/// TAL-2859: Settings › Speech's one clip at a time, a voice's preview or the assistant voice's sample, played through
/// Listen's audio player. Pressing the playing clip again stops it; starting another stops the first.
@MainActor
@Observable
public final class SpeechAudition {
    public enum Clip: Hashable, Sendable {
        case sample
        case preview(voiceID: String)
    }

    public private(set) var playing: Clip?
    public private(set) var errorMessage: String?

    @ObservationIgnored private var player: (any ListenAudioPlaying)?
    @ObservationIgnored private var loading: Task<Void, Never>?
    @ObservationIgnored private let makePlayer: @MainActor (Data) throws -> any ListenAudioPlaying
    @ObservationIgnored private let session: any ListenAudioSessionControlling
    @ObservationIgnored private let download: @Sendable (URL) async throws -> Data

    public convenience init() {
        self.init(makePlayer: { try ListenAudioPlayer(data: $0) }, session: ListenAudioSessionController(),
                  download: { try await URLSession.shared.data(from: $0).0 })
    }

    init(makePlayer: @escaping @MainActor (Data) throws -> any ListenAudioPlaying,
         session: any ListenAudioSessionControlling,
         download: @escaping @Sendable (URL) async throws -> Data) {
        self.makePlayer = makePlayer
        self.session = session
        self.download = download
    }

    /// One short sentence in the profile's own voice: `/api/tts` names no engine, so the profile's speaks.
    @discardableResult
    /// `settle` waits for the voice writes still saving: `/api/tts` speaks the profile's stored voice, not the displayed one.
    public func toggleSample(_ text: String, client: APIClient, after settle: @escaping () async -> Void = {}) -> Task<Void, Never> {
        toggle(.sample) {
            await settle()
            return try await client.synthesizeSpeech(text: text, voice: ServerTTSPolicy.defaultVoice)
        }
    }

    @discardableResult
    public func togglePreview(_ voice: SpeechVoicesPage.Voice) -> Task<Void, Never> {
        guard let url = voice.previewUrl else { return Task {} }
        let download = download
        return toggle(.preview(voiceID: voice.voiceId)) { try await download(url) }
    }

    public func stop() {
        loading?.cancel()
        loading = nil
        player?.onFinish = nil
        player?.stop()
        if player != nil { session.deactivate() }
        player = nil
        playing = nil
    }

    private func toggle(_ clip: Clip, load: @escaping () async throws -> Data) -> Task<Void, Never> {
        let wasPlaying = playing == clip
        stop()
        errorMessage = nil
        guard !wasPlaying else { return Task {} }
        playing = clip
        let task = Task { [weak self] in
            do {
                let data = try await load()
                guard let self, playing == clip, !Task.isCancelled else { return }
                let clipPlayer = try makePlayer(data)
                clipPlayer.onFinish = { [weak self, weak clipPlayer] in
                    guard let self, let clipPlayer, self.player === clipPlayer else { return }
                    self.stop()
                }
                player = clipPlayer
                session.activate()
                clipPlayer.prepareToPlay()
                if !clipPlayer.play() {
                    stop()
                    errorMessage = String(localized: "This clip couldn't play.")
                }
            } catch {
                guard let self, playing == clip, !APIError.isCancellation(error) else { return }
                errorMessage = error.localizedDescription
                playing = nil
            }
        }
        loading = task
        return task
    }
}
