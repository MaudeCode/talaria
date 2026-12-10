import AVFoundation
import Foundation
import os

/// Talk mode's open microphone from a send until its reply has played (TAL-2857). It reports the input level for
/// barge-in and keeps the last moments of audio. When the user talks over the reply, the running engine becomes the
/// next turn's capture: the held audio reaches recognition first, then every buffer that follows, with no restart.
@MainActor
final class TalkInputMonitor {
    /// Audio kept while nobody has taken the microphone over: more than a trigger's hold and its tick.
    static let keptAudio: Duration = .seconds(2)

    let format: AVAudioFormat
    private let engine: AVAudioEngine
    private let tap: TalkInputTap
    private let level: OSAllocatedUnfairLock<Float>
    private var routeWatch: AudioEngineConfigurationWatch?

    /// Opens the input with voice processing, whose echo canceller keeps the assistant's own voice out of the level.
    /// `level` receives each buffer's normalized level.
    init(engine: AVAudioEngine, level: OSAllocatedUnfairLock<Float>) throws {
        let input = engine.inputNode
        #if os(iOS)
        // Ducking is configured only on a voice-processing input, which a route may refuse.
        if (try? input.setVoiceProcessingEnabled(true)) != nil {
            // The reply plays outside this engine; keep it at full volume rather than ducked under the microphone.
            input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
        }
        #endif
        let format = input.outputFormat(forBus: 0)
        try ComposerVoiceInputPreflight.validate(recordingFormat: format)
        self.engine = engine
        self.format = format
        self.level = level
        tap = TalkInputTap(keptFrames: Self.frames(Self.keptAudio, at: format.sampleRate), level: level)
        input.installTap(onBus: 0, bufferSize: 1_024, format: format, block: Self.tapBlock(tap))
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            throw error
        }
        routeWatch = AudioEngineConfigurationWatch(engine) { [weak self] in self?.routeChanged() }
    }

    /// A route change stops the engine. On the same input format the microphone carries on; a new one, which the kept
    /// audio and any clip being written cannot follow, closes it, reading silent, so a turn it carries ends on its pause.
    private func routeChanged() {
        guard !engine.isRunning else { return }
        guard engine.inputNode.outputFormat(forBus: 0) == format, (try? engine.start()) != nil else { return stop() }
    }

    /// Keeps the last `duration` of audio, and everything after it, for `handOff(to:)`.
    func hold(last duration: Duration) {
        tap.hold(lastFrames: Self.frames(duration, at: format.sampleRate))
    }

    /// The held audio goes to `sink` at once, in order, then every new buffer as it arrives.
    func handOff(to sink: @escaping (AVAudioPCMBuffer) -> Void) {
        tap.handOff(to: sink)
    }

    func stop() {
        routeWatch = nil
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        engine.reset()
        tap.close()
        level.withLock { $0 = 0 }
    }

    private static func frames(_ duration: Duration, at sampleRate: Double) -> AVAudioFrameCount {
        let seconds = Double(duration.components.seconds) + Double(duration.components.attoseconds) / 1e18
        return AVAudioFrameCount(max(0, (seconds * sampleRate).rounded(.up)))
    }

    /// Built outside the main actor: the audio thread calls it.
    private nonisolated static func tapBlock(_ tap: TalkInputTap) -> AVAudioNodeTapBlock {
        { buffer, _ in tap.receive(buffer) }
    }
}

/// The monitor's audio-thread side: the level, the kept buffers, and the capture they go to once handed off. The capture
/// writes and encodes what it hears, so it runs in order on its own queue, never under the lock the audio thread takes
/// for every buffer nor on the main actor (TAL-3088).
final class TalkInputTap: Sendable {
    private struct State {
        var buffers: [AVAudioPCMBuffer] = []
        var frames: AVAudioFrameCount = 0
        var holding = false
        var sink: ((AVAudioPCMBuffer) -> Void)?
        var closed = false
    }

    private let keptFrames: AVAudioFrameCount
    private let level: OSAllocatedUnfairLock<Float>
    private let state = OSAllocatedUnfairLock(uncheckedState: State())
    private let delivery = DispatchQueue(label: "TalkInputTap.delivery")

    init(keptFrames: AVAudioFrameCount, level: OSAllocatedUnfairLock<Float>) {
        self.keptFrames = keptFrames
        self.level = level
    }

    func receive(_ buffer: AVAudioPCMBuffer) {
        let normalized = AudioLevel.normalized(buffer: buffer)
        level.withLock { $0 = normalized }
        guard let copy = buffer.copied() else { return }
        // Enqueued under the lock, so a handed-off capture gets the held audio and the live audio in order.
        state.withLockUnchecked { state in
            guard !state.closed else { return }
            if let sink = state.sink { return deliver([copy], to: sink) }
            state.buffers.append(copy)
            state.frames += copy.frameLength
            guard !state.holding else { return }
            Self.trim(&state, toFrames: keptFrames)
        }
    }

    func hold(lastFrames: AVAudioFrameCount) {
        state.withLockUnchecked { state in
            Self.trim(&state, toFrames: lastFrames)
            state.holding = true
        }
    }

    func handOff(to sink: @escaping (AVAudioPCMBuffer) -> Void) {
        state.withLockUnchecked { state in
            guard !state.closed else { return }
            deliver(state.buffers, to: sink)
            state.buffers = []
            state.frames = 0
            state.sink = sink
        }
    }

    /// Stops taking audio and returns once everything handed off has reached the capture, so its clip can close.
    func close() {
        state.withLockUnchecked { state in state = State(closed: true) }
        delivery.sync {}
    }

    private func deliver(_ buffers: [AVAudioPCMBuffer], to sink: @escaping (AVAudioPCMBuffer) -> Void) {
        guard !buffers.isEmpty else { return }
        nonisolated(unsafe) let buffers = buffers, sink = sink
        delivery.async { buffers.forEach(sink) }
    }

    /// Drops the oldest buffers that the newest `frames` frames do not need.
    private static func trim(_ state: inout State, toFrames frames: AVAudioFrameCount) {
        while let first = state.buffers.first, state.frames - first.frameLength >= frames {
            state.buffers.removeFirst()
            state.frames -= first.frameLength
        }
    }
}

private extension AVAudioPCMBuffer {
    /// The engine may reuse a tap's buffer, so a kept one is a copy.
    func copied() -> AVAudioPCMBuffer? {
        guard let copy = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameLength) else { return nil }
        copy.frameLength = frameLength
        let source = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: audioBufferList))
        let target = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        for (from, to) in zip(source, target) {
            guard let data = from.mData, let destination = to.mData else { continue }
            memcpy(destination, data, Int(min(from.mDataByteSize, to.mDataByteSize)))
        }
        return copy
    }
}
