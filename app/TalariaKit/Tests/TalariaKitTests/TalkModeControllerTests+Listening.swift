import XCTest
@testable import TalariaKit

/// What listening hears as a voice (TAL-3088): the room it measures, and the speech that starts a new chat's session.
extension TalkModeControllerTests {
    /// Server speech-to-text has no words until the turn ends, so the voice itself starts the session, once per turn.
    func testAVoiceWithNoWordsYetStartsTheNewChatsSessionOnce() async throws {
        try await startListening()
        recognizer.talkInputLevel = 0.6
        try await pass(300)

        XCTAssertEqual(conversation.prepareCount, 1)
    }

    /// Car noise (−35 dB) that fills the last 2 s is the room, not a voice: a voice above it still counts, and the
    /// noise after it is the pause that sends the turn.
    func testSustainedRoadNoiseIsTheRoomAndItsPauseSendsTheTurn() async throws {
        try await startListening()
        recognizer.talkInputLevel = 0.3
        try await pass(2_500)
        XCTAssertFalse(controller.isVoiced, "sustained noise is not a voice")

        recognizer.talkTranscript = "Find a charger"
        recognizer.talkInputLevel = 0.6
        try await pass(100)
        XCTAssertTrue(controller.isVoiced)
        recognizer.talkInputLevel = 0.3
        try await pass(1_000)

        try await waitUntil { self.conversation.sentTurns == ["Find a charger"] }
    }

    /// A long utterance whose level stays within 5 dB (−25 and −20 dB) for over 2 s is still a voice: speech never
    /// raises the threshold into itself, so server speech-to-text, which has no words to reset the pause, keeps it.
    func testASteadyLongUtteranceStaysAVoiceAndIsNotCutShort() async throws {
        try await startListening()
        for tick in 0..<35 {
            recognizer.talkInputLevel = tick.isMultiple(of: 2) ? 0.5 : 0.6
            try await pass(100)
        }

        XCTAssertTrue(controller.isVoiced)
        XCTAssertEqual(recognizer.finishCount, 0, "the turn is still being spoken")
    }
}
