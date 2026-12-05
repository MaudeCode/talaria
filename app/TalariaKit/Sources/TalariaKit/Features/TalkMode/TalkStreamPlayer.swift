import AudioToolbox
import AVFoundation
import Foundation
import os

/// Plays the speech stream's MP3 while it arrives (TAL-1474): each part is parsed into packets, decoded to PCM and
/// queued on an `AVAudioPlayerNode`, so the first sentence plays as soon as it lands. `onFinish` runs once every part
/// has arrived and played.
@MainActor
final class TalkStreamPlayer: TalkStreamingAudioPlaying {
    var onFinish: (@MainActor () -> Void)?
    var rate: Float = 1

    private let engine = AVAudioEngine()
    private let node = AVAudioPlayerNode()
    private let parser = MP3PacketParser()
    private let meter = OSAllocatedUnfairLock<Float>(initialState: 0)
    private var converter: AVAudioConverter?
    private var pcmFormat: AVAudioFormat?
    private var scheduledFrames: AVAudioFramePosition = 0
    private var scheduledBuffers = 0
    private var playedBuffers = 0
    private var inputFinished = false
    /// `play()` was called; the engine starts once the first packet has decoded and fixed the output format.
    private var wantsToPlay = false
    private var isPlaying = false
    private(set) var didFail = false
    private var didFinish = false
    private var meterInstalled = false

    var duration: TimeInterval {
        guard let pcmFormat else { return 0 }
        return Double(scheduledFrames) / pcmFormat.sampleRate
    }

    var currentTime: TimeInterval {
        get {
            // An unattached node throws an Objective-C exception rather than returning nil (TAL-2919).
            guard node.engine != nil, let time = node.lastRenderTime, let played = node.playerTime(forNodeTime: time) else { return 0 }
            return max(0, Double(played.sampleTime) / played.sampleRate)
        }
        set {}
    }

    var level: Float { isPlaying ? meter.withLock { $0 } : 0 }
    var hasBufferedAudio: Bool { playedBuffers < scheduledBuffers }

    func append(_ data: Data) {
        guard !didFinish else { return }
        for packets in parser.parse(data) { schedule(packets) }
    }

    func finishInput() {
        inputFinished = true
        finishIfDone()
    }

    func prepareToPlay() {}

    @discardableResult func play() -> Bool {
        guard !didFinish else { return false }
        wantsToPlay = true
        return startIfReady()
    }

    func pause() {
        wantsToPlay = false
        node.pause()
        isPlaying = false
    }

    /// Starts the engine once playback is wanted and a decoded packet has connected the node.
    private func startIfReady() -> Bool {
        guard wantsToPlay, !isPlaying, node.engine != nil else { return true }
        if !meterInstalled {
            let mixer = engine.mainMixerNode
            mixer.installTap(onBus: 0, bufferSize: 1_024, format: mixer.outputFormat(forBus: 0), block: Self.meterTap(meter))
            meterInstalled = true
        }
        do {
            if !engine.isRunning { try engine.start() }
        } catch {
            return false
        }
        node.play()
        isPlaying = true
        return true
    }

    func stop() {
        didFinish = true
        isPlaying = false
        node.stop()
        if meterInstalled { engine.mainMixerNode.removeTap(onBus: 0) }
        meterInstalled = false
        engine.stop()
    }

    private func schedule(_ packets: MP3PacketParser.Packets) {
        guard let buffer = decode(packets) else { return }
        if node.engine == nil {
            engine.attach(node)
            engine.connect(node, to: engine.mainMixerNode, format: buffer.format)
        }
        scheduledFrames += AVAudioFramePosition(buffer.frameLength)
        scheduledBuffers += 1
        node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in self?.bufferPlayed() }
        }
        if !startIfReady() { fail() }
    }

    /// The engine would not start once audio arrived: playback ends as failed.
    private func fail() {
        didFail = true
        stop()
        onFinish?()
    }

    private func bufferPlayed() {
        playedBuffers += 1
        finishIfDone()
    }

    private func finishIfDone() {
        guard inputFinished, playedBuffers == scheduledBuffers, !didFinish else { return }
        stop()
        onFinish?()
    }

    private func decode(_ packets: MP3PacketParser.Packets) -> AVAudioPCMBuffer? {
        var description = packets.format
        guard let compressedFormat = AVAudioFormat(streamDescription: &description) else { return nil }
        if converter == nil {
            guard let output = AVAudioFormat(standardFormatWithSampleRate: description.mSampleRate,
                                             channels: AVAudioChannelCount(max(1, description.mChannelsPerFrame)))
            else { return nil }
            pcmFormat = output
            converter = AVAudioConverter(from: compressedFormat, to: output)
        }
        guard let converter, let pcmFormat else { return nil }
        let compressed = AVAudioCompressedBuffer(
            format: compressedFormat, packetCapacity: AVAudioPacketCount(packets.descriptions.count),
            maximumPacketSize: packets.descriptions.map { Int($0.mDataByteSize) }.max() ?? 0
        )
        packets.bytes.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            compressed.data.copyMemory(from: base, byteCount: packets.bytes.count)
        }
        compressed.packetDescriptions?.update(from: packets.descriptions, count: packets.descriptions.count)
        compressed.packetCount = AVAudioPacketCount(packets.descriptions.count)
        compressed.byteLength = UInt32(packets.bytes.count)
        let framesPerPacket = max(1, description.mFramesPerPacket)
        let capacity = AVAudioFrameCount(packets.descriptions.count) * framesPerPacket + 4_096
        guard let output = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: capacity) else { return nil }
        nonisolated(unsafe) var handed = false
        var error: NSError?
        converter.convert(to: output, error: &error) { _, status in
            if handed {
                status.pointee = .noDataNow
                return nil
            }
            handed = true
            status.pointee = .haveData
            return compressed
        }
        return error == nil && output.frameLength > 0 ? output : nil
    }

    /// Built outside the main actor: the audio thread calls it.
    private nonisolated static func meterTap(_ meter: OSAllocatedUnfairLock<Float>) -> AVAudioNodeTapBlock {
        { buffer, _ in
            let level = AudioLevel.normalized(buffer: buffer)
            meter.withLock { $0 = level }
        }
    }
}

/// `AudioFileStream` over MP3 bytes: hands back complete packets with the stream's format. Parsing runs synchronously
/// inside `parse`, so its callbacks never outlive the call.
final class MP3PacketParser: @unchecked Sendable {
    struct Packets {
        let format: AudioStreamBasicDescription
        let bytes: Data
        let descriptions: [AudioStreamPacketDescription]
    }

    private var stream: AudioFileStreamID?
    private var format: AudioStreamBasicDescription?
    private var collected: [Packets] = []

    init() {
        let context = Unmanaged.passUnretained(self).toOpaque()
        AudioFileStreamOpen(context, { context, stream, property, _ in
            let parser = Unmanaged<MP3PacketParser>.fromOpaque(context).takeUnretainedValue()
            guard property == kAudioFileStreamProperty_DataFormat else { return }
            var description = AudioStreamBasicDescription()
            var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
            if AudioFileStreamGetProperty(stream, property, &size, &description) == noErr {
                parser.format = description
            }
        }, { context, byteCount, packetCount, bytes, descriptions in
            let parser = Unmanaged<MP3PacketParser>.fromOpaque(context).takeUnretainedValue()
            guard let format = parser.format, let descriptions, packetCount > 0 else { return }
            // The bytes can hold more than the packets: a tag between two concatenated MP3 streams sits among
            // them (TAL-2911). Copy only the packets, back to back, so the bytes always fit the decoder's buffer.
            var packetDescriptions: [AudioStreamPacketDescription] = []
            var data = Data()
            for var packet in UnsafeBufferPointer(start: descriptions, count: Int(packetCount)) {
                let start = Int(packet.mStartOffset), size = Int(packet.mDataByteSize)
                guard start >= 0, start + size <= Int(byteCount) else { continue }
                packet.mStartOffset = Int64(data.count)
                data.append(contentsOf: UnsafeRawBufferPointer(start: bytes + start, count: size))
                packetDescriptions.append(packet)
            }
            guard !packetDescriptions.isEmpty else { return }
            parser.collected.append(Packets(format: format, bytes: data, descriptions: packetDescriptions))
        }, kAudioFileMP3Type, &stream)
    }

    deinit {
        if let stream { AudioFileStreamClose(stream) }
    }

    func parse(_ data: Data) -> [Packets] {
        guard let stream, !data.isEmpty else { return [] }
        collected = []
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            _ = AudioFileStreamParseBytes(stream, UInt32(data.count), base, [])
        }
        defer { collected = [] }
        return collected
    }
}
