import XCTest
import AppIntents
@testable import TalariaKit

/// Covers the "New Chat in <Profile>" App Intent plumbing (issue #339): the profile-carrying
/// deep link, its non-aliasing with the other new-chat links, the `NewChatRequest` threading,
/// the intent itself, and the shared `ProfileEntity` mapping + cache.
final class AppIntentNewChatInProfileTests: XCTestCase {

    override func setUp() async throws {
        try await super.setUp()
        await MainActor.run {
            let router = AppIntentRouter.shared
            _ = router.takeRoute(in: router.pendingWindow)
        }
    }

    override func tearDown() async throws {
        await MainActor.run {
            let router = AppIntentRouter.shared
            _ = router.takeRoute(in: router.pendingWindow)
        }
        try await super.tearDown()
    }

    // MARK: - Deep link shape

    func testNewChatInProfileURLUsesProfileHostAndCarriesName() throws {
        let url = try XCTUnwrap(TalariaDeepLink.newChatInProfileURL(profileName: "dev"))
        XCTAssertEqual(url.scheme, TalariaDeepLink.scheme)
        XCTAssertEqual(url.host, TalariaDeepLink.newChatInProfileHost)
        XCTAssertEqual(TalariaDeepLink.profileName(fromNewChatInProfile: url), "dev")
    }

    func testBlankProfileNameProducesNoURL() {
        XCTAssertNil(TalariaDeepLink.newChatInProfileURL(profileName: ""))
        XCTAssertNil(TalariaDeepLink.newChatInProfileURL(profileName: "   "))
    }

    func testProfileNameWithSpacesAndUnicodeRoundTrips() throws {
        let name = "Work Café 工作"
        let url = try XCTUnwrap(TalariaDeepLink.newChatInProfileURL(profileName: name))
        XCTAssertEqual(TalariaDeepLink.profileName(fromNewChatInProfile: url), name)
    }

    func testProfileNameIsTrimmedOnBuildAndRead() throws {
        let url = try XCTUnwrap(TalariaDeepLink.newChatInProfileURL(profileName: "  dev  "))
        XCTAssertEqual(TalariaDeepLink.profileName(fromNewChatInProfile: url), "dev")
    }

    func testIsNewChatInProfileURLIsCaseInsensitiveOnHost() throws {
        let url = try XCTUnwrap(URL(string: "\(TalariaDeepLink.scheme)://New-Chat-Profile?profile=dev"))
        XCTAssertTrue(TalariaDeepLink.isNewChatInProfileURL(url))
    }

    func testProfileNameNilWhenQueryMissing() throws {
        let url = try XCTUnwrap(URL(string: "\(TalariaDeepLink.scheme)://new-chat-profile"))
        XCTAssertNil(TalariaDeepLink.profileName(fromNewChatInProfile: url))
    }

    func testForeignSchemeIsNotAProfileURL() throws {
        let url = try XCTUnwrap(URL(string: "https://new-chat-profile?profile=dev"))
        XCTAssertFalse(TalariaDeepLink.isNewChatInProfileURL(url))
    }

    // MARK: - Non-aliasing with the other new-chat links

    func testProfileURLDoesNotAliasPlainVoiceOrSession() throws {
        let profileURL = try XCTUnwrap(TalariaDeepLink.newChatInProfileURL(profileName: "dev"))
        XCTAssertFalse(TalariaDeepLink.isNewChatURL(profileURL))
        XCTAssertFalse(TalariaDeepLink.isNewChatVoiceURL(profileURL))
        XCTAssertNil(TalariaDeepLink.sessionID(from: profileURL))
    }

    func testPlainVoiceAndSessionURLsAreNotProfileURLs() throws {
        let plain = try XCTUnwrap(TalariaDeepLink.newChatURL)
        let voice = try XCTUnwrap(TalariaDeepLink.newChatVoiceURL)
        let session = try XCTUnwrap(TalariaDeepLink.sessionURL(sessionID: "abc123"))
        XCTAssertFalse(TalariaDeepLink.isNewChatInProfileURL(plain))
        XCTAssertFalse(TalariaDeepLink.isNewChatInProfileURL(voice))
        XCTAssertFalse(TalariaDeepLink.isNewChatInProfileURL(session))
        XCTAssertNil(TalariaDeepLink.profileName(fromNewChatInProfile: plain))
    }

    // MARK: - NewChatRequest threading

    func testNewChatRequestDefaultsToNoProfile() {
        XCTAssertNil(NewChatRequest().profileName)
    }

    func testNewChatRequestCarriesProfileName() {
        XCTAssertEqual(NewChatRequest(profileName: "dev").profileName, "dev")
    }

    // MARK: - Intent

    // MARK: - ProfileEntity mapping

    // MARK: - Cache

    func testSaveReportsChangeOnlyWhenTheSetMoves() throws {
        let cache = makeIsolatedCache()

        let dev = ProfileSummary(name: "dev", path: nil, isDefault: nil, isActive: nil,
                                 gatewayRunning: nil, model: nil, provider: nil, hasEnv: nil, skillCount: nil)
        let prod = ProfileSummary(name: "prod", path: nil, isDefault: nil, isActive: nil,
                                  gatewayRunning: nil, model: nil, provider: nil, hasEnv: nil, skillCount: nil)

        XCTAssertTrue(cache.save([dev]), "first non-empty write is a change")
        XCTAssertFalse(cache.save([dev]), "identical write is not a change")
        XCTAssertTrue(cache.save([dev, prod]), "a new profile is a change")
        XCTAssertTrue(cache.save([]), "clearing a populated cache is a change")
        XCTAssertFalse(cache.save([]), "clearing an already-empty cache is not a change")
    }

    func testCacheRoundTripsProfilesWithTheirDisplayNameAndSubtitle() throws {
        let cache = ProfileEntityCache(defaults: .ephemeral("shortcut-profile-labels"))

        let profiles = try APIClient.responseDecoder().decode(ProfilesResponse.self, from: Data(#"""
            {"profiles":[
              {"name":"default","model":"gpt","provider":"openai","model_label":"GPT","provider_label":"OpenAI"},
              {"name":"dev","model":"gpt","provider":"openai"}
            ]}
            """#.utf8))
        cache.save(try XCTUnwrap(profiles.profiles))

        let loaded = cache.loadProfiles()
        XCTAssertEqual(loaded.map(\.id), ["default", "dev"])
        XCTAssertEqual(loaded.first?.name, String(localized: "Default"))
        XCTAssertEqual(loaded.first?.subtitle, "GPT · OpenAI")
        XCTAssertEqual(loaded.last?.name, "dev")
        XCTAssertNil(loaded.last?.subtitle)
    }

    func testLegacyShortcutCacheKeepsProfileIdentityWithoutShowingRawIDs() throws {
        let defaults = UserDefaults.ephemeral("test.legacy-profileentitycache")
        defaults.set(Data(#"[{"id":"work","name":"Research Bot","subtitle":"model-id · provider-id"}]"#.utf8),
                     forKey: "cachedProfileEntities.v2")

        let profile = try XCTUnwrap(ProfileEntityCache(defaults: defaults).loadProfiles().first)
        XCTAssertEqual(profile.id, "work")
        XCTAssertEqual(profile.name, "Research Bot")
        XCTAssertNil(profile.subtitle)
    }

    /// A `ProfileEntityCache` backed by a throwaway `UserDefaults` suite so tests never touch
    /// the real app-group cache.
    private func makeIsolatedCache() -> ProfileEntityCache {
        ProfileEntityCache(defaults: .ephemeral("test.profileentitycache"))
    }
}
