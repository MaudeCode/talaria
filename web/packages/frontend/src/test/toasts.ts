import { vi } from 'vitest'
import type * as ErrorToast from '../features/toast/errorToast'
import type * as Toast from '../features/toast/toast'

// Kept here for the files of a shared worker, which reuse this module and the components that already load these toasts.
let toast: typeof Toast | undefined
let errorToast: typeof ErrorToast | undefined

/** The toast modules setup gives every test: the real ones, with calls to `showToast` and `showErrorToast` a test can read. */
export const spiedToast = (real: typeof Toast): typeof Toast => toast ??= { ...real, showToast: vi.fn(real.showToast) }
export const spiedErrorToast = (real: typeof ErrorToast): typeof ErrorToast => errorToast ??= { ...real, showErrorToast: vi.fn(real.showErrorToast) }

/** Setup's cleanup after each test: no toast, timer or recorded call is left. */
export function resetToasts(): void {
  toast?.resetToastsForTests()
  if (toast) vi.mocked(toast.showToast).mockReset()
  if (errorToast) vi.mocked(errorToast.showErrorToast).mockReset()
}
