import { vi } from 'vitest'

// Importing the dialog in setup would load Settings in every file and cache endpoints before tests can mock them.
// Keep this registration in the same module cache as the dialog, since setup itself runs again for each shared file.
let reset: (() => void) | undefined
vi.mock(import('../features/settings/FeedbackDialog'), async (original) => {
  const dialog = await original()
  reset = dialog.resetFeedbackForTests
  return dialog
})

export function resetLoadedFeedback(): void {
  reset?.()
}
