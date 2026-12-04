import Foundation

/// How a new chat starts listening: dictation in its composer (the "New Chat with Voice" App Intent, #338) or Talk mode
/// (the "Talk to Talaria" App Shortcut, TAL-1474).
public enum NewChatVoiceStart: Sendable, Equatable {
    case dictation, talkMode
}

/// A request from `ContentView` to open the New Chat composer. Carries how voice starts, if at all, and an optional
/// profile name to pin the new session to (the "New Chat in <Profile>" App Intent, #339).
/// A fresh `id` each time so a repeat invocation re-triggers navigation even if the previous
/// value lingers.
public struct NewChatRequest: Equatable, Sendable {
    public let id: UUID
    public let voiceStart: NewChatVoiceStart?
    /// When set, the new session is created pinned to this profile; nil uses the server's
    /// active profile (the plain "+" / "New Chat" behavior).
    public let profileName: String?
    public let providerID: String?
    /// Nil restores the ordinary New Chat draft. A supplied string is the entire initial text.
    public let initialDraft: String?

    public init(
        voiceStart: NewChatVoiceStart? = nil,
        profileName: String? = nil,
        providerID: String? = nil,
        initialDraft: String? = nil
    ) {
        self.id = UUID()
        self.voiceStart = voiceStart
        self.profileName = profileName
        self.providerID = providerID
        self.initialDraft = initialDraft
    }
}
