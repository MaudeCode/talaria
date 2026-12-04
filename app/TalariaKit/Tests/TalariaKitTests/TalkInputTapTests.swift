import AVFoundation
import os
import XCTest
@testable import TalariaKit

/// Talk mode's open microphone keeps the words that interrupted a reply and hands them, then the live audio, to the
/// next turn's capture in order (TAL-2857).
final class TalkInputTapTests: XCTestCase {
    private let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!

    /// 100 frames, each holding `marker`.
    private func buffer(_ marker: Float) -> AVAudioPCMBuffer {
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 100)!
        buffer.frameLength = 100
        for index in 0..<100 { buffer.floatChannelData![0][index] = marker }
        return buffer
    }

    func testTheHeldAudioThenTheLiveAudioReachTheCaptureInOrder() {
        let tap = TalkInputTap(keptFrames: 250, level: OSAllocatedUnfairLock(initialState: 0))
        let source = buffer(0)
        for marker in 1...5 {
            source.floatChannelData![0][0] = Float(marker)
            tap.receive(source)
        }
        tap.hold(lastFrames: 150)
        // The capture starts later than the kept window reaches back; nothing held is dropped meanwhile.
        for marker in 6...8 { tap.receive(buffer(Float(marker))) }
        nonisolated(unsafe) var heard: [Float] = []
        tap.handOff { heard.append($0.floatChannelData![0][0]) }
        tap.receive(buffer(9))

        XCTAssertEqual(heard, [4, 5, 6, 7, 8, 9], "the last 150 frames held, then each buffer after them")
    }
}
