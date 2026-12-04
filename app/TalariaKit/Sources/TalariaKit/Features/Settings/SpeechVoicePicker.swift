import Foundation
import Observation

/// TAL-2859: Settings › Speech › Choose a voice: ElevenLabs voices from the account or the public library, searched and
/// filtered by the server, a page at a time.
@MainActor
@Observable
public final class SpeechVoicePicker {
    /// ElevenLabs' own label values for each filter (TAL-2854's Web picker sends the same); TAL-2872 moves them to the server.
    public static let genders = ["female", "male", "neutral"]
    public static let ages = ["young", "middle_aged", "old"]
    public static let languages = ["en", "es", "fr", "de", "it", "pt", "pl", "hi", "ja", "zh", "ko", "ar"]

    public var searchText = ""
    public var source = SpeechVoicesQuery.Source.account
    public var gender: String?
    public var age: String?
    public var language: String?

    public private(set) var voices: [SpeechVoicesPage.Voice] = []
    public private(set) var nextPage: String?
    public private(set) var isLoading = false
    public private(set) var errorMessage: String?
    /// True once a page for the current query answered; until then an empty list is not "no voices".
    public private(set) var hasLoaded = false

    private var generation = 0
    @ObservationIgnored private let client: APIClient

    public init(client: APIClient) { self.client = client }

    /// The server request the page's search and filters make; reading it again after a change starts a new search.
    public var query: SpeechVoicesQuery {
        let text = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        return SpeechVoicesQuery(source: source, query: text.isEmpty ? nil : text, gender: gender, age: age, language: language)
    }

    /// True when any filter differs from the picker's opening state.
    public var isFiltered: Bool { source != .account || gender != nil || age != nil || language != nil }

    public func load() async {
        await read(query, appending: false)
    }

    public func loadMore() async {
        guard let nextPage, !isLoading else { return }
        var request = query
        request.page = nextPage
        await read(request, appending: true)
    }

    private func read(_ request: SpeechVoicesQuery, appending: Bool) async {
        generation += 1
        let current = generation
        isLoading = true
        errorMessage = nil
        if !appending { hasLoaded = false }
        defer { if generation == current { isLoading = false } }
        do {
            let page = try await client.speechVoices(request)
            guard generation == current else { return }
            voices = appending ? voices + page.voices : page.voices
            nextPage = page.nextPage
            hasLoaded = true
        } catch {
            guard generation == current, !APIError.isCancellation(error) else { return }
            errorMessage = error.localizedDescription
        }
    }
}
