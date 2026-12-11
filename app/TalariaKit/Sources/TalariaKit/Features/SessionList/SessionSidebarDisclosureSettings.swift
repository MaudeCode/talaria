import SwiftUI

public enum SessionSidebarDisclosureSettings {
    public static let regularPortraitVisibilityKey = "sessionSidebar.regular.portrait.visibility"
    public static let regularLandscapeVisibilityKey = "sessionSidebar.regular.landscape.visibility"
    static let profilesAreExpandedKey = "sessionSidebar.profilesAreExpanded"
    static let projectsAreExpandedKey = "sessionSidebar.projectsAreExpanded"
    public static let scheduledSessionsAreExpandedKey = "sessionSidebar.scheduledSessionsAreExpanded"
    public static let webhookSessionsAreExpandedKey = "sessionSidebar.webhookSessionsAreExpanded"
    static let defaultProfilesAreExpanded = false
    static let defaultProjectsAreExpanded = false
    public static let defaultGroupIsExpanded = false

    static func profilesAreExpanded(in defaults: UserDefaults = .standard) -> Bool {
        guard let value = defaults.object(forKey: profilesAreExpandedKey) as? Bool else {
            return defaultProfilesAreExpanded
        }

        return value
    }

    static func projectsAreExpanded(in defaults: UserDefaults = .standard) -> Bool {
        guard let value = defaults.object(forKey: projectsAreExpandedKey) as? Bool else {
            return defaultProjectsAreExpanded
        }

        return value
    }

    /// TAL-3122: where a collapsible sidebar group remembers whether it is open, collapsed by default; Scheduled and
    /// Webhook keep their original keys.
    public static func groupIsExpandedKey(kind: String) -> String {
        switch kind {
        case "scheduled": scheduledSessionsAreExpandedKey
        case "webhook": webhookSessionsAreExpandedKey
        default: "sessionSidebar.group.\(kind).isExpanded"
        }
    }
}
