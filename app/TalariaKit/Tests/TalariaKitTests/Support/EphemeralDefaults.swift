// Shared by the package tests and the App-hosted TalariaTests, which compiles this file too (TAL-399).
import Foundation

/// The one place a test opens a `UserDefaults` suite (TAL-2711). A suite named by a plain name keeps its plist in
/// `~/Library/Preferences`, and nothing a test does removes it for good: `removePersistentDomain(forName:)` leaves an
/// empty file, and cfprefsd writes a deleted file back seconds later with the writes it had not yet persisted. On macOS
/// each suite is therefore named by an absolute path inside this process's own temporary directory, so cfprefsd writes
/// its plist there, and the directory is deleted when the test process exits. In the App-hosted tests, on iOS, a suite
/// takes a fresh name in the simulator's container, so no two tests or runs share one.
enum EphemeralDefaults {
    /// Holds every suite's plist on macOS; other test processes have their own.
    static let directory = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        .appendingPathComponent("talaria-defaults-\(UUID().uuidString)", isDirectory: true)
    /// Runs once, on whichever thread first asks for a suite. An XCTest observer could be registered only on the main
    /// thread, which a nonisolated async test is not on (TAL-3368).
    private static let removesAllAtExit: Void = { atexit { EphemeralDefaults.removeAll() } }()

    /// A fresh, empty suite for `label`, with the name it was opened by.
    static func make(_ label: String) -> (suite: String, defaults: UserDefaults) {
        let name = "\(label).\(UUID().uuidString)"
        #if os(macOS)
        _ = removesAllAtExit
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let suite = directory.appendingPathComponent(name).path
        #else
        let suite = name
        #endif
        return (suite, UserDefaults(suiteName: suite)!)
    }

    /// Deletes every suite file this process created. A write cfprefsd persists afterwards has no directory to land in.
    static func removeAll() {
        do {
            try FileManager.default.removeItem(at: directory)
        } catch CocoaError.fileNoSuchFile {
            // No suite was ever written.
        } catch {
            print("EphemeralDefaults: could not delete \(directory.path): \(error)")
        }
    }
}

extension UserDefaults {
    /// A fresh, empty suite whose file is deleted when the test process exits.
    static func ephemeral(_ label: String = "talaria") -> UserDefaults {
        EphemeralDefaults.make(label).defaults
    }
}
