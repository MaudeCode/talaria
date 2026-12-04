import SwiftUI
import TalariaKit

struct ContextWindowIndicatorView: View {
    let snapshot: ContextWindowSnapshot?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.scenePhase) private var scenePhase
    @State private var showPopover = false
    private let ringSize: CGFloat = 30
    private let tapTargetSize: CGFloat = 44

    var body: some View {
        ZStack {
            // The VoiceOver value counts down each minute; nothing visible changes.
            if !showPopover, scenePhase == .active, cacheIsWarm {
                TimelineView(.everyMinute) { _ in button }
            } else {
                button
            }
        }
        .popover(isPresented: $showPopover) {
            if let snapshot {
                // A new `now` each minute re-renders the row, so its time left counts down while open.
                TimelineView(.everyMinute) { _ in
                    ContextWindowPopover(snapshot: snapshot, now: .now)
                }
                .presentationCompactAdaptation(.none)
                .presentationBackground(.clear)
            }
        }
    }

    private var button: some View {
        let percent = Text("\(presentation.percentageLabel) percent")
        let cache = snapshot.flatMap { ContextWindowFormatter.promptCacheSpokenLabel(from: $0, locale: locale) }.map { Text(verbatim: $0) }
        return Button(action: showContextDetails) {
            ring
                .frame(width: tapTargetSize, height: tapTargetSize)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(!presentation.isInteractive)
        .accessibilityLabel(presentation.isInteractive ? "Context usage" : "Context usage loading")
        .accessibilityValue(cache.map {
            presentation.isInteractive ? Text("\(percent), \($0)") : $0
        } ?? (presentation.isInteractive ? percent : Text(verbatim: "")))
    }

    private var ring: some View {
        ZStack {
            Circle()
                .stroke(trackColor, lineWidth: 3)
                .frame(width: ringSize, height: ringSize)

            if let percentage = presentation.percentage {
                Circle()
                    .trim(from: 0, to: CGFloat(min(percentage, 1.0)))
                    .stroke(
                        progressColor,
                        style: StrokeStyle(lineWidth: 3, lineCap: .round)
                    )
                    .frame(width: ringSize, height: ringSize)
                    .rotationEffect(.degrees(-90))
            }

            Text(presentation.percentageLabel)
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(presentation.isInteractive ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary))
        }
        .frame(width: ringSize, height: ringSize)
        .adaptiveGlass(
            .regular,
            isInteractive: presentation.isInteractive,
            fallbackMaterial: .ultraThinMaterial,
            in: Circle()
        )
    }

    private var presentation: ContextWindowIndicatorPresentation {
        ContextWindowIndicatorPresentation(snapshot: snapshot)
    }

    private func showContextDetails() {
        guard presentation.isInteractive else { return }
        showPopover = true
    }

    private var trackColor: Color {
        colorScheme == .dark ? Color.white.opacity(0.16) : Color.black.opacity(0.12)
    }

    private var cacheIsWarm: Bool {
        if case .live = presentation.promptCache { return true }
        return false
    }

    /// A warm prompt cache tints the arc with the accent (TAL-2864); its time is in the popover.
    private var progressColor: Color {
        if cacheIsWarm { return .accentColor }
        return colorScheme == .dark ? Color.white.opacity(0.92) : Color.black.opacity(0.82)
    }
}

