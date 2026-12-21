import SwiftUI
import TalariaKit

/// First launch: the welcome, features, agent prompt and Tailscale pages, which end in the Add Server sheet that
/// Settings also opens (TAL-2050). "Already have a server?" opens it from any earlier page.
struct OnboardingView: View {
    @Bindable var authManager: AuthManager
    @State private var currentPage = 0
    @State private var hasCopiedAgentPrompt = false
    @State private var hasBypassedCopyReminder = false
    @State private var isShowingCopyReminder = false
    @State private var isPresentingAddServer = false

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            VStack(spacing: 0) {
                TabView(selection: $currentPage) {
                    OnboardingWelcomePage()
                        .tag(0)

                    OnboardingFeaturesPage()
                        .tag(1)

                    OnboardingAgentPromptPage(hasCopiedAgentPrompt: $hasCopiedAgentPrompt)
                        .tag(2)

                    OnboardingTailscalePage()
                        .tag(3)
                }
                .tabViewStyle(.page(indexDisplayMode: .never))

                bottomBar
            }
        }
        .preferredColorScheme(.dark)
        .sheet(isPresented: $isPresentingAddServer) {
            AddServerView(authManager: authManager)
                .preferredColorScheme(nil)
        }
        .onChange(of: currentPage) { oldPage, newPage in
            handlePageChange(from: oldPage, to: newPage)
        }
        .alert("Copy the setup prompt first", isPresented: $isShowingCopyReminder) {
            Button("Stay Here", role: .cancel) {}
            Button("Continue Anyway") {
                hasBypassedCopyReminder = true
                advanceToNextPage()
            }
        } message: {
            Text("Copy the agent setup prompt on your desktop before continuing so Hermes Web UI and Tailscale are configured correctly.")
        }
    }

    private var bottomBar: some View {
        VStack(spacing: 16) {
            OnboardingPageIndicator(
                pageCount: OnboardingFlowPolicy.pageCount,
                currentPage: currentPage
            )

            Button(action: handlePrimaryAction) {
                Text(OnboardingFlowPolicy.primaryButtonTitle(for: currentPage))
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(OnboardingPrimaryButtonStyle())
            .accessibilityLabel(OnboardingFlowPolicy.primaryButtonTitle(for: currentPage))

            if OnboardingFlowPolicy.showsServerShortcut(for: currentPage) {
                Button {
                    isPresentingAddServer = true
                } label: {
                    Text("Already have a server?")
                        .frame(minHeight: 44)
                        // A backing view makes the 44pt frame the accessibility hit area.
                        .background(Color.black)
                }
                .font(.footnote.weight(.medium))
                .foregroundStyle(.white.opacity(0.55))
                .buttonStyle(.plain)
                .accessibilityHint("Skips setup and opens Add server.")
            }
        }
        .padding(.horizontal, 24)
        .onboardingReadableWidth()
        .padding(.top, 12)
        .padding(.bottom, 12)
        .background(
            LinearGradient(
                colors: [.clear, .black.opacity(0.6), .black],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: 50)
            .offset(y: -50)
            // The fade overlaps the page above the bar; a drag that starts on it scrolls the page.
            .allowsHitTesting(false),
            alignment: .top
        )
    }

    private func handlePrimaryAction() {
        if OnboardingFlowPolicy.shouldShowCopyReminder(
            page: currentPage,
            hasCopiedAgentPrompt: hasCopiedAgentPrompt,
            hasBypassedCopyReminder: hasBypassedCopyReminder
        ) {
            isShowingCopyReminder = true
            return
        }

        if currentPage < OnboardingFlowPolicy.lastPageIndex {
            advanceToNextPage()
        } else {
            isPresentingAddServer = true
        }
    }

    private func handlePageChange(from oldPage: Int, to newPage: Int) {
        guard OnboardingFlowPolicy.shouldInterceptForwardNavigationFromAgentPrompt(
            from: oldPage,
            to: newPage,
            hasCopiedAgentPrompt: hasCopiedAgentPrompt,
            hasBypassedCopyReminder: hasBypassedCopyReminder
        ) else {
            return
        }

        isShowingCopyReminder = true
        currentPage = oldPage
    }

    private func advanceToNextPage() {
        guard currentPage < OnboardingFlowPolicy.lastPageIndex else { return }
        withAnimation(.easeInOut(duration: 0.3)) {
            currentPage += 1
        }
    }
}

#Preview {
    OnboardingView(authManager: AuthManager())
}
