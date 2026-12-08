import Foundation
import UniformTypeIdentifiers

/// Reads files and images out of an `NSItemProvider` for the chat's paste and drop, Feedback and the share extension
/// (TAL-2955). Every read throws; each caller keeps its own size cap and maps a failure to its own message or to nil.
public enum ItemProviderLoader {
    /// `mapped` keeps a large file off the heap and stays readable after the provider removes its copy; `copied` reads
    /// the bytes into memory.
    public enum ReadMode: Sendable {
        case copied
        case mapped
    }

    public enum LoadError: Error, Equatable {
        /// The provider gave no file URL, file or data.
        case unreadable
        /// The file at `url` is over the caller's cap.
        case tooLarge(URL)
    }

    /// The file a provider's file-URL item names, read in place. Like every async read here, it runs on the caller's
    /// actor, so a caller keeps its non-Sendable provider.
    public nonisolated(nonsending) static func fileAtURL(from provider: NSItemProvider, maximumBytes: Int, mode: ReadMode) async throws -> (data: Data, url: URL) {
        try await withCheckedThrowingContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, error in
                continuation.resume(with: Result {
                    if let error { throw error }
                    guard let url = fileURL(from: item), url.isFileURL else { throw LoadError.unreadable }
                    return (try readFile(at: url, maximumBytes: maximumBytes, mode: mode), url)
                })
            }
        }
    }

    /// The provider's file representation, read inside its completion handler before the provider removes the copy.
    /// The copy has a generic name; its URL carries the type's extension.
    public nonisolated(nonsending) static func fileRepresentation(
        from provider: NSItemProvider, typeIdentifier: String, maximumBytes: Int, mode: ReadMode
    ) async throws -> (data: Data, url: URL) {
        try await withCheckedThrowingContinuation { continuation in
            _ = provider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, error in
                continuation.resume(with: Result {
                    guard let url else { throw error ?? LoadError.unreadable }
                    return (try readFile(at: url, maximumBytes: maximumBytes, mode: mode), url)
                })
            }
        }
    }

    /// The provider's data representation, in memory.
    public nonisolated(nonsending) static func dataRepresentation(from provider: NSItemProvider, typeIdentifier: String) async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            _ = provider.loadDataRepresentation(forTypeIdentifier: typeIdentifier) { data, error in
                continuation.resume(with: Result {
                    if let error { throw error }
                    guard let data else { throw LoadError.unreadable }
                    return data
                })
            }
        }
    }

    /// Checks the file's size against `maximumBytes` before reading it, inside its security scope.
    public static func readFile(at url: URL, maximumBytes: Int, mode: ReadMode) throws -> Data {
        let didStartAccessing = url.startAccessingSecurityScopedResource()
        defer {
            if didStartAccessing {
                url.stopAccessingSecurityScopedResource()
            }
        }

        if let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > maximumBytes {
            throw LoadError.tooLarge(url)
        }
        let data = try Data(contentsOf: url, options: mode == .mapped ? .alwaysMapped : [])
        guard data.count <= maximumBytes else { throw LoadError.tooLarge(url) }
        return data
    }

    /// A file-URL item as a URL: providers hand it over as a URL, its data representation or a string.
    public static func fileURL(from item: NSSecureCoding?) -> URL? {
        switch item {
        case let url as URL:
            url
        case let data as Data:
            URL(dataRepresentation: data, relativeTo: nil)
        case let string as String:
            URL(string: string) ?? URL(fileURLWithPath: string)
        default:
            nil
        }
    }
}
