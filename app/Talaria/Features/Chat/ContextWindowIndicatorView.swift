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
            if !showPopover, case .live(let deadline) = presentation.promptCache {
                if scenePhase == .active {
                    TimelineView(.everyMinute) { timeline in
                        liveButton(deadline: deadline, now: timeline.date)
                    }
                } else {
                    liveButton(deadline: deadline, now: .now)
                }
            } else if !showPopover, presentation.promptCache == .cold {
                button(cacheLabel: Text("Cold"), cacheIcon: "snowflake", cacheValue: Text("Prompt cache cold"))
            } else {
                button()
            }
        }
        .popover(isPresented: $showPopover) {
            if let snapshot {
                ContextWindowPopover(snapshot: snapshot)
                    .presentationCompactAdaptation(.none)
                    .presentationBackground(.clear)
            }
        }
    }

    private func liveButton(deadline: Date, now: Date) -> some View {
        // At zero, keep the server's live state until it sends a new state.
        let minutes = max(0, Int(deadline.timeIntervalSince(now) / 60))
        let duration = Duration.seconds(max(1, minutes) * 60)
        let units: Set<Duration.UnitsFormatStyle.Unit> = minutes >= 60 ? [.hours, .minutes] : [.minutes]
        let compact = duration.formatted(.units(allowed: units, width: .narrow).locale(locale))
        let spoken = duration.formatted(.units(allowed: units, width: .wide).locale(locale))
        return button(
            cacheLabel: Text(verbatim: minutes == 0 ? "<\(compact)" : compact),
            cacheIcon: "flame.fill",
            cacheValue: minutes == 0 ? Text("Prompt cache warm for less than a minute") : Text("Prompt cache warm for about \(spoken)")
        )
    }

    private func button(cacheLabel: Text? = nil, cacheIcon: String? = nil, cacheValue: Text? = nil) -> some View {
        let percent = Text("\(presentation.percentageLabel) percent")
        return Button(action: showContextDetails) {
            VStack(spacing: 1) {
                ring
                if let cacheLabel, let cacheIcon {
                    HStack(spacing: 2) {
                        Image(systemName: cacheIcon)
                        cacheLabel.monospacedDigit()
                    }
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(.primary)
                    .dynamicTypeSize(...DynamicTypeSize.large)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .frame(height: 12)
                }
            }
            .frame(width: tapTargetSize, height: tapTargetSize)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(!presentation.isInteractive)
        .accessibilityLabel(presentation.isInteractive ? "Context usage" : "Context usage loading")
        .accessibilityValue(cacheValue.map {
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

    private var progressColor: Color {
        colorScheme == .dark ? Color.white.opacity(0.92) : Color.black.opacity(0.82)
    }
}
