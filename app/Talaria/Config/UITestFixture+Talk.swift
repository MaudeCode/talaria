#if DEBUG
import Foundation
import os
import TalariaKit

/// `--ui-test-chat-talk`: Talk mode's walkthrough on a simulator with no microphone or speech provider (TAL-1474). A
/// scripted capture says the approved mock's two questions, the fixture streams its two answers word by word, the
/// speech stream is refused, so the finished reply plays through the fixture's single-shot TTS response.
enum UITestTalkFixture {
    static let argument = "--ui-test-chat-talk"
    static let earlier = [
        ("user", "Add lunch with Sam tomorrow at noon"),
        ("assistant", "Added. Lunch with Sam is on your calendar for tomorrow at noon."),
    ]
    static let questions = ["What's on my calendar tomorrow?", "Move the dentist to Friday."]
    static let answers = [
        "You have three things tomorrow. Standup at nine, lunch with Sam at noon, and the dentist at four thirty.",
        "Done. The dentist is now Friday at four thirty.",
    ]

    nonisolated static var isActive: Bool { ProcessInfo.processInfo.arguments.contains(argument) }

    /// The spoken turns the fixture has started, in order, and how many of their answers have finished.
    private static let turns = OSAllocatedUnfairLock(initialState: (sessionID: String?.none, spoken: [String]()))
    private static let settled = OSAllocatedUnfairLock(initialState: 0)

    static var isRunning: Bool { turns.withLock(\.spoken.count) > settled.withLock { $0 } }

    static var currentSessionID: String? { turns.withLock(\.sessionID) }
    static var currentTurnID: String { turnID(turns.withLock(\.spoken.count)) }

    static func recordTurn(_ text: String, in sessionID: String) -> String {
        turns.withLock {
            $0.sessionID = sessionID
            $0.spoken.append(text)
            return turnID($0.spoken.count)
        }
    }

    private static func turnID(_ number: Int) -> String { "ui-fixture-talk-turn-\(number)" }

    /// The answer to the latest turn.
    static var latestAnswer: String {
        let count = turns.withLock(\.spoken.count)
        return answers[max(0, min(count, answers.count) - 1)]
    }

    static func refusesSpeechStream(_ url: URL) -> Bool {
        isActive && url.path.hasPrefix("/api/sessions/") && url.path.hasSuffix("/speech")
    }

    /// A separate turn settles after each spoken answer to check which text Talk mode reads.
    static func messages() -> [[String: Any]] {
        let spoken = turns.withLock(\.spoken)
        let settledTurns = settled.withLock { $0 }
        var rows: [(role: String, text: String, turnID: String, spokenReply: String?)] =
            earlier.map { ($0.0, $0.1, turnID(0), nil) }
        for (index, question) in spoken.enumerated() {
            let number = index + 1
            rows.append(("user", question, turnID(number), nil))
            if index < settledTurns {
                let answer = answers[min(index, answers.count - 1)]
                rows.append(("assistant", answer, turnID(number), answer))
                rows.append(("assistant", "A background task finished.", "ui-fixture-background-\(number)", nil))
            }
        }
        return rows.enumerated().map { index, row in
            var message: [String: Any] = [
                "role": row.role, "content": row.text, "_turn_id": row.turnID,
                "message_id": "ui-fixture-talk-\(index)", "_ts": 2_000_000_100 + index
            ]
            if row.role == "assistant" {
                message["_anchor_activity_scene"] = [
                    "version": "activity_scene_v1", "final_answer": row.text, "terminal_state": "completed"
                ]
            }
            if let reply = row.spokenReply { message["_spoken_reply"] = reply }
            return message
        }
    }

    /// Streams the latest answer a word at a time, as the Agent writes it.
    static func streamAnswer(send: ([(String, [String: Any])]) -> Void) {
        let words = latestAnswer.split(separator: " ")
        for (index, word) in words.enumerated() {
            Thread.sleep(forTimeInterval: 0.12)
            send([("token", ["text": (index == 0 ? "" : " ") + word])])
        }
        settled.withLock { $0 += 1 }
    }
}

/// Says the mock's next question once the speaker has been quiet a moment, then stays quiet. A muted or cut-off
/// capture says the same question again.
@MainActor
final class UITestScriptedTalkCapture: TalkRecognizing {
    static let shared = UITestScriptedTalkCapture()

    private(set) var talkTranscript = ""
    private(set) var talkInputLevel = 0.0
    let talkCaptureHasStopped = false
    let talkCaptureFailure: String? = nil
    private var finishedTurns = 0
    private var speaking: Task<Void, Never>?

    /// The scripted conversation never talks over a reply.
    func startTalkMonitor() throws { throw TalkCaptureError.unavailable("") }

    func startTalkCapture(replaying: Duration?) async throws {
        talkTranscript = ""
        talkInputLevel = 0.04
        guard finishedTurns < UITestTalkFixture.questions.count else { return }
        let words = UITestTalkFixture.questions[finishedTurns].split(separator: " ")
        // The first question follows the opening; the second leaves time to mute and show the chat first.
        let pause: Duration = finishedTurns == 0 ? .seconds(1.5) : .seconds(6)
        speaking = Task { [weak self] in
            try? await Task.sleep(for: pause)
            for count in 1...words.count {
                guard let self, !Task.isCancelled else { return }
                self.talkTranscript = words.prefix(count).joined(separator: " ")
                self.talkInputLevel = count.isMultiple(of: 2) ? 0.7 : 0.45
                try? await Task.sleep(for: .milliseconds(280))
            }
            self?.talkInputLevel = 0.04
        }
    }

    func finishTalkCapture() async -> String {
        speaking?.cancel()
        if !talkTranscript.isEmpty { finishedTurns += 1 }
        return talkTranscript
    }

    func cancelTalkCapture() {
        speaking?.cancel()
        talkTranscript = ""
        talkInputLevel = 0
    }
}
#endif
