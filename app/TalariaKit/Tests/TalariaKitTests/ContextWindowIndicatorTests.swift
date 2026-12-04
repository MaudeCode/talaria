import XCTest
@testable import TalariaKit

final class ContextWindowIndicatorTests: XCTestCase {
    func testPresentationProvidesNonInteractivePlaceholderBeforeSnapshotLoads() {
        let presentation = ContextWindowIndicatorPresentation(snapshot: nil)

        XCTAssertEqual(presentation.percentageLabel, "–")
        XCTAssertFalse(presentation.isInteractive)
        XCTAssertNil(presentation.percentage)
    }

    private func makeSnapshot(
        used: Int? = nil,
        window: Int? = nil,
        percent: Int? = nil,
        thresholdTokens: Int? = nil,
        inputTokens: Int? = nil,
        outputTokens: Int? = nil,
        estimatedCost: Double? = nil
    ) -> ContextWindowSnapshot {
        ContextWindowSnapshot(
            contextUsedTokens: used,
            contextWindowTokens: window,
            contextUsagePercent: percent,
            thresholdTokens: thresholdTokens,
            inputTokens: inputTokens,
            outputTokens: outputTokens,
            estimatedCost: estimatedCost
        )
    }

    func testPresentationShowsTheServerPercent() {
        let presentation = ContextWindowIndicatorPresentation(snapshot: makeSnapshot(used: 64_000, window: 128_000, percent: 50))

        XCTAssertEqual(presentation.percentageLabel, "50")
        XCTAssertTrue(presentation.isInteractive)
        XCTAssertEqual(presentation.percentage, 0.5)
    }

    func testPresentationLabelIsTheServerIntegerWithoutFloatingPointLoss() {
        XCTAssertEqual(ContextWindowIndicatorPresentation(snapshot: makeSnapshot(used: 37_120, window: 128_000, percent: 29)).percentageLabel, "29")
    }

    func testPresentationShowsNoPercentWithoutTheServerPercent() {
        // A cumulative input total and a known window are not a ring value; only the server's percent is.
        let presentation = ContextWindowIndicatorPresentation(snapshot: makeSnapshot(window: 200_000, inputTokens: 900_000))

        XCTAssertEqual(presentation.percentageLabel, "–")
        XCTAssertFalse(presentation.isInteractive)
        XCTAssertNil(presentation.percentage)
    }

    func testSnapshotDecodesTheServerFiguresFromASession() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let session = try decoder.decode(SessionDetail.self, from: Data(#"{"session_id":"s","input_tokens":900000,"context_length":128000,"last_prompt_tokens":64000,"threshold_tokens":100000,"context_used_tokens":64000,"context_window_tokens":128000,"context_usage_percent":50,"context_threshold_percent":78}"#.utf8))

        XCTAssertEqual(ContextWindowSnapshot(session: session), ContextWindowSnapshot(
            contextUsedTokens: 64_000,
            contextWindowTokens: 128_000,
            contextUsagePercent: 50,
            contextThresholdPercent: 78,
            thresholdTokens: 100_000,
            inputTokens: 900_000,
            outputTokens: nil,
            estimatedCost: nil
        ))
    }

    func testTokensLabelFormatsK() {
        let snapshot = makeSnapshot(used: 12_345, window: 128_000)

        XCTAssertEqual(ContextWindowFormatter.tokensLabel(from: snapshot, locale: Locale(identifier: "en_US")), "12.3K / 128.0K")
    }

    func testTokensLabelFormatsM() {
        let snapshot = makeSnapshot(used: 1_500_000, window: 2_000_000)

        XCTAssertEqual(ContextWindowFormatter.tokensLabel(from: snapshot, locale: Locale(identifier: "en_US")), "1.5M / 2.0M")
    }

    func testTokensLabelReturnsUnavailableWhenMissing() {
        let snapshot = makeSnapshot()

        XCTAssertEqual(ContextWindowFormatter.tokensLabel(from: snapshot), "Unavailable")
    }

    func testPromptCacheLabelsCountDownToTheMinuteAndHoldAtZero() {
        let now = ContinuousClock.now
        let en = Locale(identifier: "en_US")
        func labels(_ cache: PromptCacheStatus?) -> [String?] {
            let snapshot = ContextWindowSnapshot(
                contextUsedTokens: nil, contextWindowTokens: nil, contextUsagePercent: nil, thresholdTokens: nil,
                inputTokens: nil, outputTokens: nil, estimatedCost: nil, promptCache: cache
            )
            return [
                ContextWindowFormatter.promptCacheLabel(from: snapshot, now: now, locale: en),
                ContextWindowFormatter.promptCacheSpokenLabel(from: snapshot, now: now, locale: en),
            ]
        }

        XCTAssertEqual(labels(.live(until: now.advanced(by: .seconds(750)))), ["Warm · 12m", "Prompt cache warm for about 12 minutes"])
        XCTAssertEqual(labels(.live(until: now.advanced(by: .seconds(30)))), ["Warm · <1m", "Prompt cache warm for less than a minute"])
        XCTAssertEqual(labels(.live(until: now.advanced(by: .seconds(-5)))), ["Warm · <1m", "Prompt cache warm for less than a minute"])
        XCTAssertEqual(labels(.cold), ["Cold", "Prompt cache cold"])
        XCTAssertEqual(labels(nil), [nil, nil])
    }

    func testThresholdLabelReturnsUnavailableWhenMissing() {
        let snapshot = makeSnapshot(used: 1_000, window: 128_000)

        XCTAssertEqual(ContextWindowFormatter.thresholdLabel(from: snapshot), "Unavailable")
    }

    func testThresholdLabelReturnsUnavailableWhenZero() {
        let snapshot = makeSnapshot(used: 1_000, window: 128_000, thresholdTokens: 0)

        XCTAssertEqual(ContextWindowFormatter.thresholdLabel(from: snapshot), "Unavailable")
    }

    func testCostLabelFormatsDollars() {
        let snapshot = makeSnapshot(used: 1_000, window: 128_000, estimatedCost: 0.1234)

        XCTAssertEqual(ContextWindowFormatter.costLabel(from: snapshot, locale: Locale(identifier: "en_US")), "$0.1234")
    }

    func testCostLabelReturnsUnavailableWhenMissing() {
        let snapshot = makeSnapshot(used: 1_000, window: 128_000)

        XCTAssertEqual(ContextWindowFormatter.costLabel(from: snapshot), "Unavailable")
    }

    func testInputTokensLabelReturnsUnavailableWhenMissing() {
        let snapshot = makeSnapshot(window: 128_000, outputTokens: 500)

        XCTAssertEqual(ContextWindowFormatter.inputTokensLabel(from: snapshot), "Unavailable")
    }

    func testOutputTokensLabelReturnsUnavailableWhenMissing() {
        let snapshot = makeSnapshot(window: 128_000, inputTokens: 500)

        XCTAssertEqual(ContextWindowFormatter.outputTokensLabel(from: snapshot), "Unavailable")
    }

    func testFormatTokensUsesLocaleDecimalSeparator() {
        let cases: [(Int, String, String)] = [
            (999, "999", "999"),
            (12_345, "12.3K", "12,3K"),
            (128_000, "128.0K", "128,0K"),
            (999_999, "1000.0K", "1000,0K"),
            (1_500_000, "1.5M", "1,5M"),
        ]
        let english = Locale(identifier: "en_US")
        let german = Locale(identifier: "de_DE")
        for (count, englishLabel, germanLabel) in cases {
            XCTAssertEqual(ContextWindowFormatter.formatTokens(count, locale: english), englishLabel)
            XCTAssertEqual(ContextWindowFormatter.formatTokens(count, locale: german), germanLabel)
        }
    }
}
