import SwiftUI

extension View {
    /// Centers onboarding content in a readable column on wide screens (iPad, the Duo inner
    /// display). iPhone widths are narrower than the column, so their layout is unchanged.
    func onboardingReadableWidth() -> some View {
        frame(maxWidth: 520).frame(maxWidth: .infinity)
    }
}

struct OnboardingPrimaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.black)
            .lineLimit(1)
            .minimumScaleFactor(0.78)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 10)
            .padding(.vertical, 15)
            .background(Color(red: 1.0, green: 0.74, blue: 0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .opacity(configuration.isPressed ? 0.78 : 1)
    }
}
