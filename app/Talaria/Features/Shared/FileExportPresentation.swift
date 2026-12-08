import SwiftUI
import TalariaKit

extension View {
    /// Presents the system file exporter while `payload` is set and clears it on dismissal. A failed
    /// write lands in `errorMessage`, which also shows the caller's own failures under `errorTitle`.
    func fileExporter(
        payload: Binding<FileExportPayload?>,
        errorTitle: LocalizedStringKey,
        errorMessage: Binding<String?>
    ) -> some View {
        fileExporter(
            isPresented: Binding(isPresent: payload),
            document: payload.wrappedValue.map { ExportedFileDocument(data: $0.data) },
            contentType: payload.wrappedValue?.contentType ?? .data,
            defaultFilename: payload.wrappedValue?.filename
        ) { result in
            if case let .failure(error) = result {
                errorMessage.wrappedValue = error.localizedDescription
            }
        }
        .messageAlert(errorTitle, message: errorMessage)
    }

    /// An OK-only alert shown while `message` is set.
    func messageAlert(_ title: LocalizedStringKey, message: Binding<String?>) -> some View {
        messageAlert(title, message: message.wrappedValue) { message.wrappedValue = nil }
    }

    /// An OK-only alert shown while `message` is set; OK or any other dismissal calls `dismiss`.
    func messageAlert(_ title: LocalizedStringKey, message: String?, dismiss: @escaping @MainActor () -> Void) -> some View {
        alert(title, isPresented: Binding(isPresent: message, dismiss: dismiss)) {
            Button("OK", action: dismiss)
        } message: {
            Text(message ?? "")
        }
    }
}

extension Binding where Value == Bool {
    /// True while `value` is set; dismissing the presentation calls `dismiss`.
    @MainActor
    init<Wrapped>(isPresent value: @escaping @autoclosure @MainActor () -> Wrapped?, dismiss: @escaping @MainActor () -> Void) {
        self.init(get: { value() != nil }, set: { if !$0 { dismiss() } })
    }

    /// True while `value` is set; dismissing the presentation clears it.
    @MainActor
    init<Wrapped>(isPresent value: Binding<Wrapped?>) {
        self.init(isPresent: value.wrappedValue, dismiss: { value.wrappedValue = nil })
    }
}
