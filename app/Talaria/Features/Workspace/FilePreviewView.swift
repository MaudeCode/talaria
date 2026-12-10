import SwiftUI
import TalariaKit

private extension View {
    /// The title, inline, when there is one; none leaves the bar's own.
    @ViewBuilder
    func inlineNavigationTitle(_ title: String?) -> some View {
        if let title {
            navigationTitle(title).navigationBarTitleDisplayMode(.inline)
        } else {
            self
        }
    }
}

struct FilePreviewView: View {
    let onAPIError: (Error) -> Void
    @Environment(\.workspaceSurface) private var background

    private let entry: WorkspaceEntry
    private let initialLine: Int?
    /// Off where the host names the file itself and the bar's title is someone else's, as beside a chat (TAL-1539).
    private let showsNavigationTitle: Bool
    /// Off for a copy of the page whose controls another copy keeps in the bar (TAL-1540).
    private let showsControls: Bool
    /// Where the reader scrolled, kept by a host that shows the file in more than one place (TAL-1540).
    private let scrollOffset: Binding<CGPoint>?
    @State private var viewModel: FilePreviewViewModel
    @State private var selectableText: SelectableTextPresentation?
    @State private var exportPayload: FileExportPayload?
    @State private var exportErrorMessage: String?
    @State private var saveConfirmationMessage: String?
    @State private var isSavingToPhotos = false
    @AppStorage(FilePreviewDisplaySettings.wrapsLinesKey) private var wrapsLines = false

    /// `initialLine` is one-based; the source viewer scrolls to it and highlights it.
    init(
        session: SessionSummary,
        server: URL,
        entry: WorkspaceEntry,
        source: WorkspaceFileLink.Source = .workspace,
        initialLine: Int? = nil,
        showsNavigationTitle: Bool = true,
        showsControls: Bool = true,
        scrollOffset: Binding<CGPoint>? = nil,
        viewModel: FilePreviewViewModel? = nil,
        onAPIError: @escaping (Error) -> Void
    ) {
        self.entry = entry
        self.initialLine = initialLine
        self.showsNavigationTitle = showsNavigationTitle
        self.showsControls = showsControls
        self.scrollOffset = scrollOffset
        self.onAPIError = onAPIError
        _viewModel = State(initialValue: viewModel ?? FilePreviewViewModel(session: session, server: server, path: entry.path ?? "", source: source))
    }

    var body: some View {
        Group {
            if viewModel.isLoading && viewModel.preview == nil {
                ProgressView("Loading file...")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMessage = viewModel.errorMessage, viewModel.preview == nil {
                ContentUnavailableView {
                    Label("Could Not Load File", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(errorMessage)
                } actions: {
                    Button("Try Again") {
                        Task { await loadFile() }
                    }
                }
            } else if let preview = viewModel.preview {
                previewContent(preview)
            } else {
                ContentUnavailableView {
                    Label("No Preview", systemImage: "doc.text.magnifyingglass")
                } description: {
                    Text(displayPath)
                }
            }
        }
        .adaptiveReadableScrollContent(maxWidth: AdaptiveReadableContentWidth.workspace)
        .inlineNavigationTitle(showsNavigationTitle ? displayName : nil)
        .toolbar { if showsControls { previewToolbar } }
        .task(id: entry.path) {
            await loadFile()
        }
        .refreshesLive(on: .runEnded, showsStatus: viewModel.preview != nil) {
            await loadFile()
        }
        .refreshable {
            await loadFile()
        }
        .fileExporter(payload: $exportPayload, errorTitle: "Export Failed", errorMessage: $exportErrorMessage)
        .fullScreenCover(item: $selectableText) { selection in
            SelectableTextPresentationView(selection: selection)
        }
        .messageAlert("Saved", message: $saveConfirmationMessage)
    }

    @ToolbarContentBuilder
    private var previewToolbar: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            if isSourcePreview {
                Button {
                    wrapsLines.toggle()
                } label: {
                    Image(systemName: wrapsLines ? "arrow.turn.down.left" : "arrow.left.and.right")
                }
                .accessibilityLabel(wrapsLines ? "Disable code line wrapping" : "Enable code line wrapping")
            }

            if viewModel.canSaveImageToPhotos {
                Button {
                    Task { await saveImageToPhotos() }
                } label: {
                    Image(systemName: "photo")
                }
                .disabled(exportActionsAreDisabled)
                .accessibilityLabel("Save image to Photos")
            }
        }

        if viewModel.canExportFile {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await exportFile() }
                } label: {
                    Label("Export file", systemImage: "square.and.arrow.up")
                }
                .disabled(exportActionsAreDisabled)
                .accessibilityLabel("Export file")
            }
            .overflowPriority(.share)
        }
    }

    @ViewBuilder
    private func previewContent(_ preview: FilePreviewContent) -> some View {
        switch preview {
        case let .text(file) where rendersMarkdown:
            markdownContent(file.content ?? "", chunks: viewModel.markdownChunks)
        case let .text(file):
            sourceContent(file)
        case let .image(file):
            imageContent(file)
        case .audio:
            // The workspace file browser never produces audio previews; this
            // arm only keeps the shared `FilePreviewContent` switch exhaustive.
            unavailableContent(String(localized: "Preview is not available for this file type."))
        case let .unavailable(message):
            unavailableContent(message)
        }
    }

    private func unavailableContent(_ message: String) -> some View {
        ContentUnavailableView {
            Label("No Preview", systemImage: "doc.questionmark")
        } description: {
            VStack(spacing: 8) {
                Text(message)
                Text(displayPath)
                    .font(.footnote)
                    .fontDesign(.monospaced)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func markdownContent(_ content: String, chunks: [MarkdownPreviewChunk]) -> some View {
        ScrollView {
            MarkdownPreviewDocument(chunks: chunks) {
                fileHeader
            }
            .padding()
        }
        .keepsScrollOffset(scrollOffset)
        .contentShape(Rectangle())
        .contextMenu { copyActions(for: content) }
        .background(background)
    }

    private func sourceContent(_ file: FileResponse) -> some View {
        let content = file.content ?? ""
        return VStack(alignment: .leading, spacing: 0) {
            fileHeader
                .padding(.horizontal)
                .padding(.vertical, 8)

            Divider()

            SourceFileView(
                content: content,
                path: displayPath,
                serverLanguage: file.language,
                targetLine: initialLine,
                wrapsLines: wrapsLines,
                scrollOffset: scrollOffset
            )
        }
        .contentShape(Rectangle())
        .contextMenu { copyActions(for: content) }
        .background(background)
    }

    /// Whole-file Copy and the exact multiline Select Text sheet.
    @ViewBuilder
    private func copyActions(for content: String) -> some View {
        Button {
            selectableText = SelectableTextPresentation(
                id: "file-preview:\(displayPath)",
                text: content
            )
        } label: {
            Label("Select Text", systemImage: "text.cursor")
        }

        Button {
            PlatformHooks.copyText(content)
        } label: {
            Label("Copy", systemImage: "doc.on.doc")
        }
    }

    private var isSourcePreview: Bool {
        if case .text = viewModel.preview, !rendersMarkdown {
            return true
        }
        return false
    }

    /// Markdown renders as prose unless a link asked for a line: the rendered
    /// document has no line numbers, so a targeted link uses the source viewer.
    private var rendersMarkdown: Bool {
        initialLine == nil && viewModel.isMarkdownPath
    }

    @ViewBuilder
    private func imageContent(_ file: ImageFilePreview) -> some View {
        if let image = file.preparedImage {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    fileHeader

                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity)
                        .accessibilityLabel(displayName)
                }
                .padding()
            }
            .background(background)
        } else {
            unavailableContent(String(localized: "Could not preview this image."))
        }
    }

    private var fileHeader: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(displayPath)
                .font(.caption)
                .fontDesign(.monospaced)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)

            if let metadataText {
                Text(metadataText)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var displayName: String {
        let name = entry.name?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let name, !name.isEmpty else {
            return String(localized: "File")
        }
        return name
    }

    private var displayPath: String {
        let path: String?
        if case let .text(file) = viewModel.preview {
            path = file.displayPath ?? file.path ?? entry.path
        } else {
            path = entry.path
        }

        let trimmedPath = path?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let trimmedPath, !trimmedPath.isEmpty else {
            return displayName
        }
        return trimmedPath
    }

    private var metadataText: String? {
        var parts: [String] = []

        if case let .text(file) = viewModel.preview, let size = file.size {
            parts.append(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))
        } else if case let .image(file) = viewModel.preview {
            parts.append(ByteCountFormatter.string(fromByteCount: Int64(file.originalByteCount), countStyle: .file))
        }

        if case let .text(file) = viewModel.preview, let lines = file.lines {
            parts.append(String(localized: "\(lines) lines"))
        }

        return parts.isEmpty ? nil : parts.joined(separator: " - ")
    }

    private func loadFile() async {
        await viewModel.load(path: entry.path ?? "")
        if let lastError = viewModel.lastError {
            onAPIError(lastError)
        }
    }

    private func exportFile() async {
        do {
            exportPayload = try await viewModel.exportPayload()
        } catch {
            exportErrorMessage = error.localizedDescription
            onAPIError(error)
        }
    }

    private func saveImageToPhotos() async {
        isSavingToPhotos = true
        defer {
            isSavingToPhotos = false
        }

        do {
            let payload = try await viewModel.exportPayload()
            guard payload.isImage else {
                throw PhotoLibrarySaveError.notImage
            }

            try await PhotoLibrarySaver.saveImageData(payload.data)
            saveConfirmationMessage = String(localized: "Image saved to Photos.")
        } catch {
            exportErrorMessage = error.localizedDescription
            onAPIError(error)
        }
    }

    private var exportActionsAreDisabled: Bool {
        viewModel.isExporting || isSavingToPhotos
    }
}

/// A Markdown file drawn a chunk at a time, so only the chunks on screen parse and lay out (TAL-844). A file with one
/// chunk draws through one renderer, as before.
struct MarkdownPreviewDocument<Header: View>: View {
    let chunks: [MarkdownPreviewChunk]
    @ViewBuilder let header: Header

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            header
                .padding(.bottom, 12)

            ForEach(chunks) { chunk in
                MarkdownRenderer(content: chunk.text, isStreaming: false)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, chunk.topSpacing)
            }
        }
    }
}
