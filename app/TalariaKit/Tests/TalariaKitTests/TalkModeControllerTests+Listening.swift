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
}
