import AVFoundation
import Foundation
import os

/// The socket `LiveTranscriptionStream` talks through. Production is the server's `URLSessionWebSocketTask`; tests script
/// one.
protocol TranscriptionStreamSocket: Sendable {
    func send(_ message: URLSessionWebSocketTask.Message) async throws
    /// Throws once the socket closes or fails.
    func receive() async throws -> URLSessionWebSocketTask.Message
    func close()
}

extension URLSessionWebSocketTask: TranscriptionStreamSocket {
    func close() {
        cancel(with: .normalClosure, reason: nil)
    }
}

/// A server frame of `/api/transcribe/stream` (the Web contracts' `TranscribeStreamEventSchema`).
struct TranscribeStreamEvent: Decodable, Sendable {
    /// `partial`, `final` or `error`.
    let type: String
    /// A `partial`'s text for the whole recording so far.
    let text: String?
    /// The silence that ends a Talk turn after this `partial` (TAL-3138); older servers omit it.
    let endOfSpeechMs: Int?
    /// A `final`'s transcript.
    let transcript: String?
    /// Whether the `final` is worth committing; older servers omit it.
    let hasUsableTranscript: Bool?
}

extension TranscribeResponse {
    /// The stream's `final`, read like the upload's reply: one the server calls unusable is no speech.
    init(streamFinal final: TranscribeStreamEvent) {
        let transcript = final.transcript?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        // Old-server fallback: a final without `has_usable_transcript` is usable when it has words.
        let usable = final.hasUsableTranscript ?? !transcript.isEmpty
        self.init(ok: true, transcript: usable ? transcript : "", error: nil, noSpeech: !usable)
    }
}

/// One live transcription over `/api/transcribe/stream` (TAL-3137, protocol in the Web contracts' `transcribe-stream.ts`):
/// the start frame, each `append`ed PCM block in order, then the end frame from `finish`. Partials reach `onPartial`, each
/// with its end of speech (TAL-3138).
/// `finish` returns the `final`, or nil once the stream failed, closed without one, fell behind or timed out, so the
/// caller transcribes its recording instead.
final class LiveTranscriptionStream: Sendable {
    /// Every input is converted to 16 kHz mono s16le.
    static let sampleRate = 16_000
    /// About 8 s of audio waiting to go out, as on Web: a socket that far behind is better served by the recording.
    static let maximumBacklogBytes = 256 * 1_024
    /// The sidecar's finalize waits up to 20 s for the provider, as on Web.
    static let finalTimeout: Duration = .seconds(25)

    private enum Frame { case audio(Data), end }
    private enum Outcome { case undecided, decided(TranscribeStreamEvent?) }

    private let socket: any TranscriptionStreamSocket
    private let frames: AsyncStream<Frame>.Continuation
    /// Bytes appended and not yet sent.
    private let backlog: OSAllocatedUnfairLock<Int>
    private let outcome: Task<TranscribeStreamEvent?, Never>

    init(socket: any TranscriptionStreamSocket, onPartial: @escaping @Sendable (String, Int?) -> Void) {
        let (stream, frames) = AsyncStream<Frame>.makeStream()
        let backlog = OSAllocatedUnfairLock(initialState: 0)
        self.socket = socket
        self.frames = frames
        self.backlog = backlog
        outcome = Task { await Self.run(socket, frames: stream, backlog: backlog, onPartial: onPartial) }
    }

    /// Queues one block of PCM behind the ones before it; never blocks the capture calling it.
    func append(_ pcm: Data) {
        let behind = backlog.withLock { bytes in
            bytes += pcm.count
            return bytes > Self.maximumBacklogBytes
        }
        guard !behind else { return cancel() }
        frames.yield(.audio(pcm))
    }

    /// Ends the audio and waits for the `final`, at most `timeout` on `clock`; a cancelled caller stops waiting at once.
    func finish<C: Clock>(within timeout: Duration, clock: C) async -> TranscribeStreamEvent? where C.Duration == Duration {
        frames.yield(.end)
        frames.finish()
        let socket = socket
        let timer = Task {
            guard (try? await clock.sleep(for: timeout)) != nil else { return }
            socket.close()
        }
        defer { timer.cancel() }
        return await withTaskCancellationHandler { await outcome.value } onCancel: { socket.close() }
    }

    /// Closes the socket, which cancels the server's session.
    func cancel() {
        frames.finish()
        socket.close()
    }

    private static func run(
        _ socket: any TranscriptionStreamSocket,
        frames: AsyncStream<Frame>,
        backlog: OSAllocatedUnfairLock<Int>,
        onPartial: @escaping @Sendable (String, Int?) -> Void
    ) async -> TranscribeStreamEvent? {
        await withTaskGroup(of: Outcome.self) { group in
            group.addTask { await send(frames, to: socket, backlog: backlog) }
            group.addTask { await receive(from: socket, onPartial: onPartial) }
            for await outcome in group {
                guard case .decided(let final) = outcome else { continue }
                // Wakes whichever side still waits on the socket.
                socket.close()
                group.cancelAll()
                return final
            }
            return nil
        }
    }

    private static func send(_ frames: AsyncStream<Frame>, to socket: any TranscriptionStreamSocket, backlog: OSAllocatedUnfairLock<Int>) async -> Outcome {
        do {
            try await socket.send(.string(#"{"sample_rate":\#(sampleRate)}"#))
            for await frame in frames {
                switch frame {
                case .audio(let pcm):
                    try await socket.send(.data(pcm))
                    backlog.withLock { $0 -= pcm.count }
                case .end:
                    try await socket.send(.string(#"{"eos":true}"#))
                }
            }
            return .undecided
        } catch {
            return .decided(nil)
        }
    }

    private static func receive(from socket: any TranscriptionStreamSocket, onPartial: @Sendable (String, Int?) -> Void) async -> Outcome {
        let decoder = APIClient.responseDecoder()
        while true {
            // A close or failure before the `final` leaves the recording to transcribe.
            guard let message = try? await socket.receive() else { return .decided(nil) }
            guard case .string(let text) = message,
                  let event = try? decoder.decode(TranscribeStreamEvent.self, from: Data(text.utf8))
            else { continue }
            switch event.type {
            case "partial": if let partial = event.text { onPartial(partial, event.endOfSpeechMs) }
            case "final": return .decided(event)
            case "error": return .decided(nil)
            default: continue
            }
        }
    }
}

/// Microphone buffers as the stream's 16 kHz mono s16le PCM. The converter keeps resampling state between buffers, so one
/// capture uses it from its one queue, in order.
final class LiveTranscriptionPCM: @unchecked Sendable {
    private let converter: AVAudioConverter
    private let output: AVAudioFormat

    init?(from input: AVAudioFormat) {
        guard let output = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: Double(LiveTranscriptionStream.sampleRate),
            channels: 1,
            interleaved: true
        ), let converter = AVAudioConverter(from: input, to: output) else { return nil }
        converter.downmix = true
        self.converter = converter
        self.output = output
    }

    /// The buffer's samples in the stream's format, or nil when it cannot be converted.
    func convert(_ buffer: AVAudioPCMBuffer) -> Data? {
        // Room past the buffer's own share, so frames the resampler held back from the last call come out too.
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * output.sampleRate / buffer.format.sampleRate).rounded(.up)) + 512
        guard let converted = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: capacity) else { return nil }
        nonisolated(unsafe) var supplied = false
        var error: NSError?
        let status = converter.convert(to: converted, error: &error) { _, inputStatus in
            guard !supplied else {
                inputStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            inputStatus.pointee = .haveData
            return buffer
        }
        guard status != .error, let samples = converted.int16ChannelData else { return nil }
        return Data(bytes: samples[0], count: Int(converted.frameLength) * MemoryLayout<Int16>.size)
    }
}
