import AVFoundation
import os
import XCTest
@testable import TalariaKit

/// Talk mode's live transcription (TAL-3137): the frames it sends over `/api/transcribe/stream`, the partials and final
/// it reads back, and every way it ends without a final so the turn's clip is uploaded instead.
final class LiveTranscriptionStreamTests: XCTestCase {
    func testTheStartFrameThenThePCMInOrderThenTheEndBringTheFinal() async throws {
        let frames = try TranscribeStreamFrames()
        let socket = ScriptedTranscriptionSocket(answerToEnd: frames.final)
        let partials = LockedTestValue<[String]>([])
        let endsOfSpeech = LockedTestValue<[Int?]>([])
        let stream = LiveTranscriptionStream(socket: socket) { text, endOfSpeech in
            partials.value.append(text)
            endsOfSpeech.value.append(endOfSpeech)
        }
        frames.partials.forEach(socket.reply)

        stream.append(Data([1, 2]))
        stream.append(Data([3, 4]))
        let final = await stream.finish(within: .seconds(25), clock: ManualTestClock())

        XCTAssertEqual(socket.sent, [.text(#"{"sample_rate":16000}"#), .pcm(Data([1, 2])), .pcm(Data([3, 4])), .text(#"{"eos":true}"#)])
        XCTAssertEqual(partials.value, ["Ship the", "Ship the release notes"])
        XCTAssertEqual(endsOfSpeech.value, [1_200, 500], "Each partial's end of speech reaches Talk mode (TAL-3138)")
        XCTAssertEqual(final.map(TranscribeResponse.init(streamFinal:))?.transcript, "Ship the release notes.")
        XCTAssertTrue(socket.closed)
    }

    func testAnErrorFrameEndsTheStreamWithoutAFinal() async throws {
        let socket = ScriptedTranscriptionSocket(answerToEnd: try TranscribeStreamFrames().error)
        let stream = LiveTranscriptionStream(socket: socket) { _, _ in }

        let final = await stream.finish(within: .seconds(25), clock: ManualTestClock())

        XCTAssertNil(final)
        XCTAssertTrue(socket.closed)
    }

    func testAServerHangUpBeforeTheFinalEndsTheStreamWithoutOne() async {
        let socket = ScriptedTranscriptionSocket()
        let stream = LiveTranscriptionStream(socket: socket) { _, _ in }
        socket.hangUp()

        let final = await stream.finish(within: .seconds(25), clock: ManualTestClock())

        XCTAssertNil(final)
    }

    func testAudioPastTheBacklogClosesTheStream() async throws {
        let socket = ScriptedTranscriptionSocket(answerToEnd: try TranscribeStreamFrames().final)
        let stream = LiveTranscriptionStream(socket: socket) { _, _ in }

        stream.append(Data(count: LiveTranscriptionStream.maximumBacklogBytes + 1))

        XCTAssertTrue(socket.closed)
        let final = await stream.finish(within: .seconds(25), clock: ManualTestClock())
        XCTAssertNil(final)
    }

    func testNoFinalWithinTheTimeoutClosesTheStream() async throws {
        let socket = ScriptedTranscriptionSocket()
        let stream = LiveTranscriptionStream(socket: socket) { _, _ in }
        let clock = ManualTestClock()
        let finishing = Task { await stream.finish(within: LiveTranscriptionStream.finalTimeout, clock: clock) }
        addTeardownBlock { finishing.cancel() }

        try await waitUntil { clock.sleeperCount == 1 }
        await clock.advance(by: LiveTranscriptionStream.finalTimeout)

        let final = await finishing.value
        XCTAssertNil(final)
        XCTAssertTrue(socket.closed)
    }

    func testACancelledWaitClosesTheStream() async throws {
        let socket = ScriptedTranscriptionSocket()
        let stream = LiveTranscriptionStream(socket: socket) { _, _ in }
        let finishing = Task { await stream.finish(within: LiveTranscriptionStream.finalTimeout, clock: ManualTestClock()) }

        finishing.cancel()

        let final = await finishing.value
        XCTAssertNil(final)
        XCTAssertTrue(socket.closed)
    }

    /// The microphone's float buffers reach the stream as 16 kHz mono s16le: a third of the frames at 48 kHz.
    func testPCMIsSixteenKilohertzMonoSigned16() throws {
        let input = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let pcm = try XCTUnwrap(LiveTranscriptionPCM(from: input))
        var samples: [Int16] = []
        for _ in 0..<10 {
            let data = try XCTUnwrap(pcm.convert(Self.buffer(input, frames: 4_800, value: 0.5)))
            samples += data.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
        }

        // 1 s at 48 kHz; the resampler keeps a few milliseconds of its filter back.
        XCTAssertTrue((15_800...16_000).contains(samples.count), "\(samples.count) frames")
        XCTAssertEqual(Double(samples[samples.count / 2]), 0.5 * 32_767, accuracy: 200)
    }

    /// TAL-3137 AC3: the words that interrupted a reply reach the stream ahead of the live microphone, and the clip the
    /// turn falls back to holds them too, in the same order.
    func testHeldAudioReachesTheStreamAndTheClipBeforeTheLiveAudio() async throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let clipURL = FileManager.default.temporaryDirectory.appendingPathComponent("talaria-live-clip-\(UUID().uuidString).caf")
        addTeardownBlock { try? FileManager.default.removeItem(at: clipURL) }
        let clip = try AVAudioFile(forWriting: clipURL, settings: format.settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        let socket = ScriptedTranscriptionSocket(answerToEnd: try TranscribeStreamFrames().final)
        let stream = LiveTranscriptionStream(socket: socket) { _, _ in }
        let tap = TalkInputTap(keptFrames: 1_000, level: OSAllocatedUnfairLock(initialState: 0))

        for marker in 1...3 { tap.receive(Self.buffer(format, frames: 100, value: Float(marker) / 10)) }
        tap.hold(lastFrames: 1_000)
        tap.handOff(to: ComposerVoiceInputController.recordingSink(writingTo: clip, format: format, streamingTo: stream))
        tap.receive(Self.buffer(format, frames: 100, value: 0.4))
        tap.close()
        _ = await stream.finish(within: .seconds(25), clock: ManualTestClock())

        let streamed = socket.sent.compactMap { sent -> Int16? in
            guard case .pcm(let data) = sent else { return nil }
            return data.withUnsafeBytes { $0.load(as: Int16.self) }
        }
        XCTAssertEqual(streamed.map { (Double($0) / 3_276.7).rounded() }, [1, 2, 3, 4])
        let recorded = try AVAudioFile(forReading: clipURL)
        let read = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: recorded.processingFormat, frameCapacity: 400))
        try recorded.read(into: read)
        XCTAssertEqual(stride(from: 0, to: 400, by: 100).map { (read.floatChannelData![0][$0] * 10).rounded() }, [1, 2, 3, 4])
    }

    private static func buffer(_ format: AVAudioFormat, frames: AVAudioFrameCount, value: Float) -> AVAudioPCMBuffer {
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames)!
        buffer.frameLength = frames
        for index in 0..<Int(frames) { buffer.floatChannelData![0][index] = value }
        return buffer
    }
}
