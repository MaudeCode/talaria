import XCTest
@testable import TalariaKit

/// On-device dictation picks a locale with a speech model when the device's own region has none (TAL-862).
final class ComposerSpeechLocaleResolverTests: XCTestCase {
    func testResolverPicksALocaleWithASpeechModel() {
        let supported: Set<Locale> = Set(["en-US", "zh-CN", "hi-IN", "hi-IN-translit"].map(Locale.init(identifier:)))
        let rows: [(rule: String, current: String, preferred: [String], supported: Set<Locale>, expected: String?)] = [
            ("region without a model falls back to English (US)", "en_PK", ["en-PK"], supported, "en-US"),
            ("script is ignored for the same language and region", "zh-Hans-CN", [], supported, "zh-CN"),
            ("plain locale is kept over its variant", "hi-IN", [], supported, "hi-IN"),
            ("variant locale is not chosen over the plain one", "hi_IN@calendar=gregorian", [], supported, "hi-IN"),
            ("supported current locale is kept", "zh_CN", ["en-US"], supported, "zh-CN"),
            ("preferred language wins over the English fallback", "en_PK", ["fr-FR", "hi-IN"], supported, "hi-IN"),
            ("no matching candidate gives nil", "en_PK", ["fr-FR"], [Locale(identifier: "de-DE")], nil),
        ]
        for row in rows {
            let resolved = ComposerSpeechLocaleResolver.resolve(
                current: Locale(identifier: row.current),
                preferredLanguages: row.preferred,
                supported: row.supported
            )
            XCTAssertEqual(resolved?.identifier, row.expected, row.rule)
        }
    }

    // MARK: - Controller

    /// English (Pakistan) has no speech model, so dictation asks for an `en-US` recognizer instead of failing.
    @MainActor
    func testControllerBuildsTheRecognizerForTheResolvedLocale() async {
        let requested = await requestedRecognizerLocales(resolving: Locale(identifier: "en-US"))

        XCTAssertEqual(requested.locales, ["en-US"])
    }

    /// With no usable locale, no recognizer is built and the existing unavailable message stays.
    @MainActor
    func testControllerKeepsTheUnavailableMessageWhenNoLocaleMatches() async {
        let requested = await requestedRecognizerLocales(resolving: nil)

        XCTAssertEqual(requested.locales, [])
        XCTAssertEqual(
            requested.errorMessage,
            String(localized: "On-device speech recognition is not available for the current locale.")
        )
    }

    /// Starts on-device-only dictation with `locale` as the resolved speech locale and records each locale the
    /// recognizer factory is asked for. The factory builds nothing, so no speech authorization or audio starts.
    @MainActor
    private func requestedRecognizerLocales(resolving locale: Locale?) async -> (locales: [String], errorMessage: String?) {
        var locales: [String] = []
        let controller = ComposerVoiceInputController(
            speechRecognizerFactory: { locale in
                locales.append(locale.identifier)
                return nil
            },
            speechLocale: { locale }
        )
        controller.providerPreference = .onDeviceOnly
        await controller.toggle(currentDraft: "")
        return (Array(Set(locales)).sorted(), controller.errorMessage)
    }
}
