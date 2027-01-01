import type * as FeedbackDialog from '../features/settings/FeedbackDialog'

// Importing the dialog in setup would load Settings in every file. Setup passes it through here when a test loads it, and
// this module keeps its reset for the later files of a shared worker, which reuse the loaded dialog.
let reset: (() => void) | undefined
export function keepFeedbackReset(dialog: typeof FeedbackDialog): typeof FeedbackDialog {
  reset = dialog.resetFeedbackForTests
  return dialog
}

export function resetLoadedFeedback(): void {
  reset?.()
}
