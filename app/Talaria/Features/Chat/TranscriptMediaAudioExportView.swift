import SwiftUI
import TalariaKit

struct TranscriptMediaAudioExportView: View {
    let reference: TranscriptMediaReference
    var initialData: Data?
    let loadMediaData: () async -> Data?

    var body: some View {
        TranscriptMediaExporter(
            reference: reference,
            kind: .audio,
            errorTitle: "Media Action Failed",
            loadFailure: String(localized: "Could not load media."),
            initialData: initialData,
            loadMediaData: loadMediaData
        ) { isExporting, data, export in
            HStack(alignment: .center, spacing: 8) {
                InlineAudioPlayerView(title: reference.displayName) {
                    await data()
                }
                .frame(maxWidth: 280)

                Button(action: export) {
                    Image(systemName: "square.and.arrow.up")
                        .font(.system(size: 15, weight: .semibold))
                        // A 44 pt touch target that grows past the glyph's trailing edge, so the glyph keeps its place.
                        .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.chatTactile(.icon))
                .disabled(isExporting)
                .accessibilityLabel(String(localized: "Export audio \(reference.displayName)"))
            }
            .accessibilityElement(children: .contain)
        }
    }
}

/// Loads a media reference's data once, for playback and export alike, and exports it when its label asks.
struct TranscriptMediaExporter<Label: View>: View {
    let reference: TranscriptMediaReference
    let kind: TranscriptMediaResolvedExportKind
    let errorTitle: LocalizedStringKey
    let loadFailure: String
    let loadMediaData: () async -> Data?
    /// The label, given whether an export is loading, the cached data loader and the export action.
    let label: (Bool, @escaping () async -> Data?, @escaping () -> Void) -> Label

    @State private var cachedData: Data?
    @State private var exportPayload: FileExportPayload?
    @State private var isExporting = false
    @State private var errorMessage: String?

    init(
        reference: TranscriptMediaReference,
        kind: TranscriptMediaResolvedExportKind,
        errorTitle: LocalizedStringKey,
        loadFailure: String,
        initialData: Data?,
        loadMediaData: @escaping () async -> Data?,
        @ViewBuilder label: @escaping (Bool, @escaping () async -> Data?, @escaping () -> Void) -> Label
    ) {
        self.reference = reference
        self.kind = kind
        self.errorTitle = errorTitle
        self.loadFailure = loadFailure
        self.loadMediaData = loadMediaData
        self.label = label
        _cachedData = State(initialValue: initialData)
    }

    var body: some View {
        label(isExporting, data, { Task { await export() } })
            .fileExporter(payload: $exportPayload, errorTitle: errorTitle, errorMessage: $errorMessage)
    }

    private func data() async -> Data? {
        if let cachedData {
            return cachedData
        }

        let data = await loadMediaData()
        guard !Task.isCancelled else { return nil }
        cachedData = data
        return data
    }

    private func export() async {
        isExporting = true
        defer {
            isExporting = false
        }

        guard let data = await data() else {
            errorMessage = loadFailure
            return
        }

        exportPayload = TranscriptMediaExportSupport.payload(for: reference, data: data, resolvedKind: kind)
    }
}
