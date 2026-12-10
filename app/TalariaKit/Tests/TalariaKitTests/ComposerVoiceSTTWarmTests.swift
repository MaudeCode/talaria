import XCTest
@testable import TalariaKit

/// Server dictation asks the server to load its STT engine when recording starts, so a cold local
/// model loads while the user speaks instead of during the upload's transcription (TAL-916).
@MainActor
final class ComposerVoiceSTTWarmTests: APIClientTestCase {
    func testServerDictationStartWarmsTheEngineWhenTheServerSupportsIt() async throws {
        let warmed = expectation(description: "POST /api/transcribe/warm")
        let controller = try makeController(capability: "warmable") { warmed.fulfill() }

        await controller.toggle(currentDraft: "")

        await fulfillment(of: [warmed], timeout: 10)
    }

    func testServerDictationStartSkipsTheWarmWhenTheServerDoesNotSupportIt() async throws {
        let warmed = LockedTestValue(false)
        let checked = LockedTestValue(false)
        let controller = try makeController(capability: "unwarmable", onCapability: { checked.value = true }) { warmed.value = true }
        let decided = expectation(description: "The warm-up decided")
        await controller.apiClient?.setOnWarmTranscriptionFinished { decided.fulfill() }

        await controller.toggle(currentDraft: "")
        await fulfillment(of: [decided], timeout: 10)

        XCTAssertTrue(checked.value, "The start never read the capability")
        XCTAssertFalse(warmed.value, "The start warmed a server that does not support it")
    }

    /// Talk mode warms the engine once per conversation (TAL-3088), so a Talk turn's capture leaves it alone: only the
    /// dictation after it reads the capability.
    func testATalkTurnsCaptureLeavesTheWarmUpToTalkMode() async throws {
        let reads = LockedTestValue(0)
        let controller = try makeController(capability: "warmable", onCapability: { reads.value += 1 }) {}
        let decided = expectation(description: "The dictation's warm-up decided")
        // A Talk turn's own warm-up, the bug, finishes too; the count below reports it.
        decided.assertForOverFulfill = false
        await controller.apiClient?.setOnWarmTranscriptionFinished { decided.fulfill() }

        do {
            try await controller.startTalkCapture(replaying: nil)
            XCTFail("The denied microphone cannot capture")
        } catch {}
        await controller.toggle(currentDraft: "")
        await fulfillment(of: [decided], timeout: 10)

        XCTAssertEqual(reads.value, 1)
    }

    func testStartingVoiceInAnotherComposerCancelsTheFirstPermissionRequest() async throws {
        var permission: CheckedContinuation<Bool, Never>?
        let first = try makeController(capability: "unwarmable", permission: {
            await withCheckedContinuation { permission = $0 }
        }) {}
        let second = try makeController(capability: "unwarmable") {}
        let start = Task { await first.toggle(currentDraft: "First draft") }
        while permission == nil { await Task.yield() }
        await second.toggle(currentDraft: "Second draft")
        XCTAssertEqual(first.state, .idle, "Starting voice in another pane must cancel the previous recorder before requesting permission")
        permission?.resume(returning: false)
        await start.value
    }

    /// A server-first controller whose server answers the capability from the shared fixture. The
    /// microphone stays denied, so no audio hardware is touched.
    private func makeController(
        capability name: String,
        onCapability: @escaping @Sendable () -> Void = {},
        permission: @escaping () async -> Bool = { false },
        onWarm: @escaping @Sendable () -> Void
    ) throws -> ComposerVoiceInputController {
        let fixtures = try JSONSerialization.jsonObject(with: sharedContractFixture("transcribe-capability")) as? [String: Any]
        let capability = try JSONSerialization.data(withJSONObject: XCTUnwrap(fixtures?[name]))
        let routes: TestRoutes = [
            "GET /api/transcribe/capability": .reply { request in
                onCapability()
                return apiTestJSONResponse(String(decoding: capability, as: UTF8.self), for: request)
            },
            "POST /api/transcribe/warm": .reply { request in
                onWarm()
                return apiTestJSONResponse(#"{"ok": true}"#, for: request)
            },
        ]
        let client = makeClient(handler: routes.handle)
        let controller = ComposerVoiceInputController(
            speechRecognizerFactory: { _ in nil },
            microphonePermissionRequester: permission
        )
        controller.apiClient = client
        controller.providerPreference = .serverFirst
        return controller
    }
}
