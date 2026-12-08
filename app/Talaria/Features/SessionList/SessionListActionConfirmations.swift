import SwiftUI
import TalariaKit

struct SessionActionConfirmations: ViewModifier {
    @Bindable var viewModel: SessionListViewModel
    @Binding var sessionPendingDeletion: SessionSummary?
    @Binding var isConfirmingBulkDelete: Bool
    @Binding var projectPendingDeletion: ProjectSummary?

    let deleteSession: (SessionSummary) -> Void
    let deleteSelectedSessions: () -> Void
    let deleteProject: (ProjectSummary) -> Void

    func body(content: Content) -> some View {
        content
            .messageAlert("Session Action Failed", message: viewModel.actionErrorMessage) {
                viewModel.clearActionError()
            }
            .alert(
                "Delete Session?",
                isPresented: Binding(isPresent: $sessionPendingDeletion)
            ) {
                Button("Cancel", role: .cancel) {
                    sessionPendingDeletion = nil
                }

                Button("Delete", role: .destructive) {
                    let session = sessionPendingDeletion
                    sessionPendingDeletion = nil

                    if let session {
                        deleteSession(session)
                    }
                }
            } message: {
                Text("This removes the session from the Hermes server. Use this only on a session you no longer need.")
            }
            .alert(
                "Delete \(viewModel.selectedSessionCount) Chats?",
                isPresented: $isConfirmingBulkDelete
            ) {
                Button("Cancel", role: .cancel) {}

                Button("Delete", role: .destructive) {
                    deleteSelectedSessions()
                }
            } message: {
                Text("This removes the selected chats from the Hermes server.")
            }
            .alert(
                "Delete Project?",
                isPresented: Binding(isPresent: $projectPendingDeletion)
            ) {
                Button("Cancel", role: .cancel) {
                    projectPendingDeletion = nil
                }

                Button("Delete", role: .destructive) {
                    let project = projectPendingDeletion
                    projectPendingDeletion = nil

                    if let project {
                        deleteProject(project)
                    }
                }
            } message: {
                Text("Sessions in this project will be moved to No project. The sessions themselves will not be deleted.")
            }
    }
}
