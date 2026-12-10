import Foundation

/// A chat link that names a file in the session workspace: a `file:` URL, an
/// absolute path under the workspace, or an explicit `./`, `../`, or `~/` path,
/// each with an optional `:line[:column]` suffix or `#L12[C3]` fragment.
///
/// `path` is workspace-relative and `/`-joined, the same identity the file
/// browser sends to `/api/file`. The lexical containment check here is only a
/// preflight so an obviously foreign destination keeps the system link
/// behaviour; it cannot see symlinks, so the server stays the authority on what
/// a session may read and its denied/missing errors surface unchanged.
///
/// Bare relative destinations (`src/main.swift`) are not file links: a relative
/// web URL looks the same, so they keep the ordinary link behaviour.
public struct WorkspaceFileLink: Hashable, Identifiable, Sendable {
    /// Where the server reads the file: inside the session workspace, or read-only via `source=local` (TAL-3093).
    public enum Source: String, Hashable, Sendable {
        case workspace
        case local
    }

    public let path: String
    /// One-based; nil when the destination named no line.
    public let line: Int?
    public let source: Source

    public var id: String { "\(source.rawValue):\(path):\(line ?? 0)" }

    /// A workspace or local path the server named, taken literally: no link parsing, so `#`, `%` and `:` stay in the name
    /// (TAL-1968).
    public init(path: String, line: Int? = nil, source: Source = .workspace) {
        self.path = path
        self.line = line
        self.source = source
    }

    public var name: String {
        path.split(separator: "/").last.map(String.init) ?? path
    }

    /// The transcript renderer hands the tapped destination over as a `URL`;
    /// `absoluteString` keeps positions, fragments, and percent encoding intact.
    public static func parse(_ url: URL, workspaceRoot: String?) -> WorkspaceFileLink? {
        parse(url.absoluteString, workspaceRoot: workspaceRoot)
    }

    /// Nil when the destination is not a file link, the workspace root is
    /// unknown (for unprojected links), or the path lexically resolves outside the workspace. A root of
    /// `/` is a valid, if unusual, workspace.
    public static func parse(_ destination: String, workspaceRoot: String?) -> WorkspaceFileLink? {
        let trimmed = destination.trimmingCharacters(in: .whitespacesAndNewlines)
        if let projected = parseProjectedServerLink(trimmed) {
            return projected
        }
        guard let rootComponents = components(ofAbsolutePath: workspaceRoot ?? ""),
              let target = fileTarget(of: trimmed)
        else { return nil }

        let position = splitPosition(path: target.path, fragment: target.fragment)
        guard let absolute = absoluteComponents(for: position.path, rootComponents: rootComponents),
              absolute.count > rootComponents.count,
              absolute.starts(with: rootComponents)
        else { return nil }

        return WorkspaceFileLink(
            path: absolute.dropFirst(rootComponents.count).joined(separator: "/"),
            line: position.line
        )
    }

    // MARK: - Parsing

    /// TAL-3093: server-projected `./api/file?...` and `/api/file?...` links carry the resolved path, optional line,
    /// and `source` (`workspace` or `local`), so they work without requiring a local `workspaceRoot`.
    private static func parseProjectedServerLink(_ destination: String) -> WorkspaceFileLink? {
        guard destination.hasPrefix("./api/file?") || destination.hasPrefix("/api/file?"),
              let components = URLComponents(string: destination),
              components.scheme == nil,
              components.host == nil,
              components.path == "./api/file" || components.path == "/api/file",
              let queryItems = components.percentEncodedQueryItems
        else { return nil }

        func queryValue(_ name: String) -> String? {
            guard let raw = queryItems.first(where: { $0.name == name })?.value else { return nil }
            let spaces = raw.replacingOccurrences(of: "+", with: "%20")
            return spaces.removingPercentEncoding ?? spaces
        }

        guard let path = queryValue("path"),
              !path.isEmpty
        else { return nil }

        let source: Source
        switch queryValue("source") {
        case nil, "workspace":
            source = .workspace
        case "local":
            source = .local
        default:
            return nil
        }

        let line = queryValue("line").flatMap { raw -> Int? in
            guard raw.allSatisfy(\.isNumber), let value = Int(raw), value > 0 else { return nil }
            return value
        }
        return WorkspaceFileLink(path: path, line: line, source: source)
    }

    private struct Target {
        let path: String
        let fragment: String
    }

    /// The decoded path and fragment of a destination that could name a file;
    /// nil for any other scheme or an unaccepted prefix.
    private static func fileTarget(of destination: String) -> Target? {
        if destination.lowercased().hasPrefix("file:") {
            guard let url = URL(string: destination), url.scheme?.lowercased() == "file" else { return nil }
            // A file on another host is not this workspace's file.
            let host = (url.host() ?? "").lowercased()
            guard host.isEmpty || host == "localhost" else { return nil }
            let path = url.path(percentEncoded: false)
            guard path.hasPrefix("/") else { return nil }
            return Target(path: path, fragment: url.fragment(percentEncoded: false) ?? "")
        }

        // `//host/path` is a protocol-relative web link, never a file; `./api/...` and `/api/...` are server routes.
        guard !destination.hasPrefix("//"),
              !isServerAPIRoute(destination),
              ["/", "./", "../", "~/"].contains(where: destination.hasPrefix)
        else { return nil }

        var path = destination
        var fragment = ""
        if let hashIndex = path.firstIndex(of: "#") {
            fragment = String(path[path.index(after: hashIndex)...])
            path = String(path[..<hashIndex])
        }
        if let queryIndex = path.firstIndex(of: "?") {
            path = String(path[..<queryIndex])
        }
        return Target(
            path: path.removingPercentEncoding ?? path,
            fragment: fragment.removingPercentEncoding ?? fragment
        )
    }

    private static func isServerAPIRoute(_ destination: String) -> Bool {
        destination.firstMatch(of: /^\.?\/api(?:[\/?#]|$)/.ignoresCase()) != nil
    }

    /// Strips `:line[:column]` from the path, or reads `L12[C3]` / `L12-L20` from the
    /// fragment when the path carries no suffix. Zero and negative lines are
    /// dropped; columns and range ends are accepted so the path parses, but only the start line is kept.
    private static func splitPosition(path: String, fragment: String) -> (path: String, line: Int?) {
        if let match = path.firstMatch(of: /:(\d+)(?::\d+)?$/) {
            return (String(path[..<match.range.lowerBound]), positiveInt(match.1))
        }
        if let match = fragment.firstMatch(of: /^L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/.ignoresCase()) {
            return (path, positiveInt(match.1))
        }
        return (path, nil)
    }

    private static func positiveInt(_ digits: Substring) -> Int? {
        guard let value = Int(digits), value > 0 else { return nil }
        return value
    }

    /// `~/` expands to the home directory the workspace root sits in
    /// (`/Users/<name>` or `/home/<name>`); `./` and `../` start at the root.
    private static func absoluteComponents(for path: String, rootComponents: [String]) -> [String]? {
        if path.hasPrefix("/") {
            return components(ofAbsolutePath: path)
        }
        if path.hasPrefix("~/") {
            guard rootComponents.count >= 2, ["Users", "home"].contains(rootComponents[0]) else { return nil }
            return normalize(Array(rootComponents.prefix(2)) + path.dropFirst(2).split(separator: "/").map(String.init))
        }
        return normalize(rootComponents + path.split(separator: "/").map(String.init))
    }

    private static func components(ofAbsolutePath path: String) -> [String]? {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/") else { return nil }
        return normalize(trimmed.split(separator: "/").map(String.init))
    }

    /// Collapses `.` and `..`; nil when `..` would climb above the filesystem root.
    private static func normalize(_ components: [String]) -> [String]? {
        var result: [String] = []
        for component in components {
            switch component {
            case "", ".":
                continue
            case "..":
                guard result.popLast() != nil else { return nil }
            default:
                result.append(component)
            }
        }
        return result
    }
}
