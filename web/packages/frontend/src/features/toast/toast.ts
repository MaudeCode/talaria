/** Minimal toast store (legacy `showToast`). Rendered by <Toaster /> into a polite live region. */
import { useSyncExternalStore, type ReactNode } from 'react'

export interface ToastAction {
  id: string
  label: string
  style: 'default' | 'primary' | 'destructive'
  onSelect: () => void | Promise<void>
  /** Shows the action as an icon button whose tooltip and accessible name are `label`. */
  icon?: ReactNode
  /** ⌘ or Ctrl plus this key runs the action while its toast shows, unless focus is in a text field. */
  shortcut?: string
}
export interface Toast {
  id: string
  revision?: string | undefined
  text: string
  title?: string | undefined
  ttl: number
  kind: 'info' | 'warning' | 'error'
  visible: boolean
  dismissible: boolean
  actions: ToastAction[]
  onDismiss?: (() => void | Promise<void>) | undefined
  onBodySelect?: (() => void | Promise<void>) | undefined
  bodyLabel?: string | undefined
}
/** How long a dismissed toast stays mounted: the room's 120 ms delay and 340 ms close (dialogs.css), plus slack. */
const TOAST_EXIT_MS = 480
let toasts: Toast[] = []
let seq = 0
const listeners = new Set<() => void>()
const removalTimers = new Map<string, ReturnType<typeof setTimeout>>()
const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>()
const emit = () => { for (const l of listeners) l() }

const clearTimer = (timers: Map<string, ReturnType<typeof setTimeout>>, id: string) => {
  const timer = timers.get(id)
  if (timer !== undefined) clearTimeout(timer)
  timers.delete(id)
}

const remove = (id: string) => {
  clearTimer(removalTimers, id)
  clearTimer(expiryTimers, id)
  toasts = toasts.filter((toast) => toast.id !== id)
  emit()
}
export const removeToast = (id: string): void => { remove(id) }

export function dismissToast(id: string, reason: 'programmatic' | 'manual' | 'timeout' = 'programmatic'): void {
  const toast = toasts.find((item) => item.id === id)
  if (!toast || (!toast.visible && reason === 'manual')) return
  if (!toast.visible) { remove(id); return }
  if (reason === 'manual') void toast?.onDismiss?.()
  toasts = toasts.map((toast) => toast.id === id ? { ...toast, visible: false } : toast)
  emit()
  clearTimer(removalTimers, id)
  const revision = toast?.revision
  removalTimers.set(id, setTimeout(() => {
    const current = toasts.find((item) => item.id === id)
    if (current && !current.visible && current.revision === revision) remove(id)
  }, TOAST_EXIT_MS))
}

export function showToast(text: string, ttl = 2500, kind: 'info' | 'error' = 'info'): void {
  showRichToast({ id: `local-${String(++seq)}`, text, ttl, kind, dismissible: false, actions: [] })
}

export function showRichToast(input: Omit<Toast, 'visible'>): void {
  const existing = toasts.find((toast) => toast.id === input.id)
  if (existing) {
    if (existing.revision === input.revision) {
      toasts = toasts.map((toast) => toast.id === input.id ? { ...input, visible: toast.visible } : toast)
      emit()
      return
    }
    clearTimer(removalTimers, input.id)
    clearTimer(expiryTimers, input.id)
    toasts = toasts.map((toast) => toast.id === input.id ? { ...input, visible: false } : toast)
  } else {
    toasts = [...toasts, { ...input, visible: false }]
  }
  emit()
  const revision = input.revision
  requestAnimationFrame(() => {
    // Commit the closed style first: on an idle page nothing else computes it before this flip, and a transition needs a style to start from.
    void document.documentElement.offsetHeight
    toasts = toasts.map((toast) => toast.id === input.id && toast.revision === revision ? { ...toast, visible: true } : toast)
    emit()
  })
  if (input.ttl > 0) expiryTimers.set(input.id, setTimeout(() => {
    if (toasts.some((toast) => toast.id === input.id && toast.revision === revision)) dismissToast(input.id, 'timeout')
  }, input.ttl))
}

/** TAL-2602: drops every toast and pending timer so no test inherits another's toasts (called by the shared test setup). */
export function resetToastsForTests(): void {
  for (const timer of [...removalTimers.values(), ...expiryTimers.values()]) clearTimeout(timer)
  removalTimers.clear()
  expiryTimers.clear()
  toasts = []
  emit()
}

export function useToasts(): Toast[] {
  return useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l) }, () => toasts, () => toasts)
}
