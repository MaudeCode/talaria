import XCTest
@testable import TalariaKit

/// On-device dictation picks a locale with a speech model when the device's own region has none (TAL-862).
final class ComposerSpeechLocaleResolverTests: XCTestCase {
    private let supported: Set<Locale> = Set(["en-US", "zh-CN", "hi-IN", "hi-IN-translit"].map(Locale.init(identifier:)))

    private func resolve(_ current: String, preferred: [String] = []) -> String? {
        ComposerSpeechLocaleResolver.resolve(
            current: Locale(identifier: current),
            preferredLanguages: preferred,
            supported: supported
        )?.identifier
    }

    func testRegionWithoutAModelFallsBackToEnglishUS() {
        XCTAssertEqual(resolve("en_PK", preferred: ["en-PK"]), "en-US")
    }

    func testScriptIsIgnoredForTheSameLanguageAndRegion() {
        XCTAssertEqual(resolve("zh-Hans-CN"), "zh-CN")
    }

    func testVariantLocaleIsNotChosenOverThePlainOne() {
        XCTAssertEqual(resolve("hi-IN"), "hi-IN")
        XCTAssertEqual(resolve("hi_IN@calendar=gregorian"), "hi-IN")
    }

    func testSupportedCurrentLocaleIsKept() {
        XCTAssertEqual(resolve("zh_CN", preferred: ["en-US"]), "zh-CN")
    }

    func testPreferredLanguageWinsOverTheEnglishFallback() {
        XCTAssertEqual(resolve("en_PK", preferred: ["fr-FR", "hi-IN"]), "hi-IN")
    }

    func testNoMatchingCandidateGivesNil() {
        XCTAssertNil(
            ComposerSpeechLocaleResolver.resolve(
                current: Locale(identifier: "en_PK"),
                preferredLanguages: ["fr-FR"],
                supported: [Locale(identifier: "de-DE")]
            )
        )
    }

    // MARK: - Controller

    /// English (Pakistan) has no speech model, so dictation asks for an `en-US` recognizer instead of failing.
    @MainActor
    func testControllerBuildsTheRecognizerForTheResolvedLocale() async {
        let requested = await requestedRecognizerLocales(supported: supported)

        XCTAssertEqual(requested.locales, ["en-US"])
    }

    /// With no usable locale, no recognizer is built and the existing unavailable message stays.
    @MainActor
    func testControllerKeepsTheUnavailableMessageWhenNoLocaleMatches() async {
        let requested = await requestedRecognizerLocales(supported: [Locale(identifier: "de-DE")])

        XCTAssertEqual(requested.locales, [])
        XCTAssertEqual(
            requested.errorMessage,
            String(localized: "On-device speech recognition is not available for the current locale.")
        )
    }

    /// Starts on-device-only dictation for `en_PK` and records each locale the recognizer factory is asked for.
    /// The factory builds nothing, so no speech authorization or audio starts.
    @MainActor
    private func requestedRecognizerLocales(supported: Set<Locale>) async -> (locales: [String], errorMessage: String?) {
        var locales: [String] = []
        let controller = ComposerVoiceInputController(
            speechRecognizerFactory: { locale in
                locales.append(locale.identifier)
                return nil
            },
            speechLocale: {
                ComposerSpeechLocaleResolver.resolve(
                    current: Locale(identifier: "en_PK"),
                    preferredLanguages: ["en-PK"],
                    supported: supported
                )
            }
        )
        controller.providerPreference = .onDeviceOnly
        await controller.toggle(currentDraft: "")
        return (Array(Set(locales)).sorted(), controller.errorMessage)
    }
}
