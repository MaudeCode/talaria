import SwiftUI
import UIKit
import TalariaKit

struct TranscriptMediaFileExportView: View {
    let reference: TranscriptMediaReference
    var initialData: Data?
    let loadMediaData: () async -> Data?

    var body: some View {
        TranscriptMediaExporter(
            reference: reference,
            kind: .data,
            errorTitle: "Download Failed",
            loadFailure: String(localized: "Could not load file."),
            initialData: initialData,
            loadMediaData: loadMediaData
        ) { isExporting, _, export in
            HStack(spacing: 8) {
                Image(systemName: "doc")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(Color(.secondaryLabel))

                VStack(alignment: .leading, spacing: 2) {
                    Text(reference.displayName)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color(.label))
                        .lineLimit(1)
                        .truncationMode(.middle)

                    Text(isExporting
                         ? String(localized: "Loading…")
                         : String(localized: "Tap to download"))
                        .font(.caption2)
                        .foregroundStyle(Color(.secondaryLabel))
                        .lineLimit(1)
                }

                Spacer(minLength: 8)

                Button(action: export) {
                    Image(systemName: "square.and.arrow.down")
                        .font(.system(size: 15, weight: .semibold))
                        // A 44 pt touch target around the glyph that takes no row space, so the row keeps its height.
                        .chatMinimumHitTarget(horizontalPadding: 15, verticalPadding: 14, in: Rectangle())
                }
                .buttonStyle(.chatTactile(.icon))
                .disabled(isExporting)
                .accessibilityLabel(String(localized: "Download \(reference.displayName)"))
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: 240, alignment: .leading)
            .background(Color(.secondarySystemBackground))
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(Color(.separator).opacity(0.35), lineWidth: 0.5)
            )
            .accessibilityElement(children: .contain)
        }
    }
}
