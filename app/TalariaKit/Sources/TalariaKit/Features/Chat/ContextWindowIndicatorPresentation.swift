import Foundation
import SwiftUI

public struct ContextWindowIndicatorPresentation: Equatable, Sendable {
    let percent: Int?
    public let promptCache: PromptCacheStatus?

    public init(snapshot: ContextWindowSnapshot?) {
        percent = snapshot?.contextUsagePercent
        promptCache = snapshot?.promptCache
    }

    public var percentage: Double? {
        percent.map { Double($0) / 100 }
    }

    public var percentageLabel: String {
        guard let percent else { return "–" }
        return "\(percent)"
    }

    public var isInteractive: Bool {
        percentage != nil
    }
}
