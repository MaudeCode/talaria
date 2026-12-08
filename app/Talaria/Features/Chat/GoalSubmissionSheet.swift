import SwiftUI

struct GoalSubmissionSheet: View {
    @Environment(\.dismiss) private var dismiss

    @Binding var goalDraft: String
    let isSubmitting: Bool
    let onSubmit: (String) -> Void

    var body: some View {
        NavigationStack {
            TextEditor(text: $goalDraft)
                .font(.body)
                .padding()
                .scrollContentBackground(.hidden)
                .background(Color(.systemGroupedBackground))
                .navigationTitle("Set Goal")
                .navigationBarTitleDisplayMode(.inline)
                .sheetActions(
                    confirm: "Set",
                    isEnabled: !goalDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !isSubmitting,
                    onCancel: { dismiss() },
                    onConfirm: {
                        let submittedGoal = goalDraft
                        dismiss()
                        onSubmit(submittedGoal)
                    }
                )
        }
        .presentationDetents([.medium, .large])
        .adaptiveFormPresentation()
    }
}
