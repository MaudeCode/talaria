import Foundation
@testable import TalariaKit

/// A live transcription socket a test scripts (TAL-3137): it records every frame the client sends, in order, and hands
/// the client the server frames the test gives it.
final class ScriptedTranscriptionSocket: TranscriptionStreamSocket, @unchecked Sendable {
    enum Sent: Equatable {
        case text(String)
        case pcm(Data)
    }

    private let lock = NSLock()
    private var frames: [Sent] = []
    private var isClosed = false
    private let replies = AsyncStream<String>.makeStream()
    /// Read only by the client's one receive loop.
    private var reader: AsyncStream<String>.Iterator
    private let answerToEnd: String?

    /// `answerToEnd` is the server frame the end frame brings, such as the `final`.
    init(answerToEnd: String? = nil) {
        reader = replies.stream.makeAsyncIterator()
        self.answerToEnd = answerToEnd
    }

    var sent: [Sent] { lock.withLock { frames } }
    var closed: Bool { lock.withLock { isClosed } }

    /// The server sends `frame`.
    func reply(_ frame: String) {
        replies.continuation.yield(frame)
    }

    /// The server closes the socket.
    func hangUp() {
        replies.continuation.finish()
    }

    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        let frame: Sent
        switch message {
        case .string(let text): frame = .text(text)
        case .data(let data): frame = .pcm(data)
        @unknown default: return
        }
        guard lock.withLock({ () -> Bool in
            guard !isClosed else { return false }
            frames.append(frame)
            return true
        }) else { throw URLError(.cancelled) }
        if frame == .text(#"{"eos":true}"#), let answerToEnd { reply(answerToEnd) }
    }

    func receive() async throws -> URLSessionWebSocketTask.Message {
        var reader = reader
        defer { self.reader = reader }
        guard let frame = await reader.next() else { throw URLError(.networkConnectionLost) }
        return .string(frame)
    }

    func close() {
        lock.withLock { isClosed = true }
        replies.continuation.finish()
    }
}

/// The shared contract's live transcription frames (`contracts/fixtures/transcribe-stream.json`) as the server sends them.
struct TranscribeStreamFrames {
    let partials: [String]
    let final: String
    let error: String

    init() throws {
        let fixture = try JSONSerialization.jsonObject(with: sharedContractFixture("transcribe-stream")) as? [String: Any]
        let events = fixture?["events"] as? [Any] ?? []
        let text = { (value: Any?) throws -> String in
            String(decoding: try JSONSerialization.data(withJSONObject: value ?? [:]), as: UTF8.self)
        }
        partials = try events.dropLast().map(text)
        final = try text(events.last)
        error = try text(fixture?["unavailable"])
    }
}
