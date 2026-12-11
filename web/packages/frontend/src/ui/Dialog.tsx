import { Dialog as BaseDialog } from '@base-ui/react/dialog'
import { AlertDialog as BaseAlertDialog } from '@base-ui/react/alert-dialog'
import { memo, type CSSProperties, type KeyboardEventHandler, type ReactNode } from 'react'
import { cn } from './cn'
import { BACKDROP_MOTION, DIALOG_MOTION, playExitOnUnmount } from './popupMotion'

export interface DialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: ReactNode
  /** One header control beside the title (the Updating dialog's Hide). */
  action?: ReactNode
  children?: ReactNode
  className?: string | undefined
  /** Width cap in px; the dialog is 92% of the page up to this (TAL-1987: `%`, never `vw`). */
  maxWidth?: number | undefined
  /** Replaces the title's default size and weight. */
  titleClassName?: string | undefined
  /** Where focus goes on close; by default the element focused before it opened. */
  finalFocus?: BaseDialog.Popup.Props['finalFocus']
  /** Where focus goes on open; by default the first focusable element. */
  initialFocus?: BaseDialog.Popup.Props['initialFocus']
  /** Keys pressed anywhere in the dialog, its own surface included. */
  onKeyDown?: KeyboardEventHandler<HTMLDivElement> | undefined
}

/** A closing dialog keeps what it last showed through its exit: its parent has usually cleared those values already. */
const HeldWhileClosing = memo(function HeldWhileClosing({ children }: { open: boolean; children: ReactNode }) {
  return children
}, (_, next) => !next.open)

const BACKDROP = cn('fixed inset-0 z-[1300] bg-black/50', BACKDROP_MOTION)

/** Modal dialog: focus trap, escape, backdrop click, and aria wiring via Base UI. */
export function Dialog({ open, onOpenChange, title, description, action, children, className, maxWidth = 520, titleClassName, finalFocus, initialFocus, onKeyDown }: DialogProps) {
  const heading = <>
    <BaseDialog.Title className={cn('text-strong [overflow-wrap:anywhere]', titleClassName ?? 'text-base font-semibold')}>{title}</BaseDialog.Title>
    {description && <BaseDialog.Description className="mt-1 text-sm text-muted [overflow-wrap:anywhere]">{description}</BaseDialog.Description>}
  </>
  return (
    <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop ref={playExitOnUnmount} className={BACKDROP} />
        <BaseDialog.Popup ref={playExitOnUnmount} initialFocus={initialFocus} finalFocus={finalFocus} onKeyDown={onKeyDown} style={{ '--dialog-max': `${maxWidth}px` } as CSSProperties} className={cn('fixed left-1/2 top-1/2 z-[1301] max-h-[90dvh] overflow-y-auto w-[min(92%,var(--dialog-max))] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-surface p-5 text-text shadow-md outline-none', DIALOG_MOTION, className)}>
          <HeldWhileClosing open={open}>
            {action ? <div className="flex items-start gap-3"><div className="min-w-0 flex-1">{heading}</div>{action}</div> : heading}
            <div className="mt-4">{children}</div>
          </HeldWhileClosing>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  )
}

/** TAL-2131 (§12): a dialog's confirm and cancel buttons, the one place a button keeps its words. */
export function DialogFooter({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('flex flex-wrap justify-end gap-2', className)}>{children}</div>
}

export interface ConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: string | undefined
  confirmLabel: string
  cancelLabel: string
  danger?: boolean
  onConfirm: () => void | Promise<void>
  /** A second, destructive way to confirm, beside the main one (TAL-1260: Restore everything). */
  alternate?: { label: string; onConfirm: () => void | Promise<void> } | undefined
  finalFocus?: DialogProps['finalFocus']
  /** Structured detail the confirmation binds (TAL-1563: the exact replay a user consents to). */
  children?: ReactNode
}

// The confirmed change shows at once (optimistic writes); the dialog never waits for the server.
// Module scope: React Compiler cannot lower try/finally inside a component.
function confirmThenClose(confirm: () => void | Promise<void>, close: () => void) {
  try { void Promise.resolve(confirm()).catch(() => undefined) } finally { close() }
}

/** Destructive confirmation (alert dialog semantics: no outside-click dismissal). */
export function ConfirmDialog({ open, onOpenChange, title, description, confirmLabel, cancelLabel, danger, onConfirm, alternate, finalFocus, children }: ConfirmDialogProps) {
  const action = (label: string, destructive: boolean | undefined, confirm: () => void | Promise<void>) => (
    <button
      type="button"
      className={cn('rounded-md px-3 py-1.5 text-sm font-medium', destructive ? 'bg-error text-white' : 'bg-accent text-accent-fg')}
      onClick={() => { confirmThenClose(confirm, () => onOpenChange(false)) }}
    >
      {label}
    </button>
  )
  return (
    <BaseAlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseAlertDialog.Portal>
        <BaseAlertDialog.Backdrop ref={playExitOnUnmount} className={BACKDROP} />
        <BaseAlertDialog.Popup ref={playExitOnUnmount} finalFocus={finalFocus} className={cn('fixed left-1/2 top-1/2 z-[1301] flex max-h-[90dvh] w-[min(92%,440px)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-border bg-surface p-5 text-text shadow-md outline-none', DIALOG_MOTION)}>
          <HeldWhileClosing open={open}>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <BaseAlertDialog.Title className="text-base font-semibold text-strong">{title}</BaseAlertDialog.Title>
              {description && <BaseAlertDialog.Description className="mt-1 whitespace-pre-line text-sm text-muted [overflow-wrap:anywhere]">{description}</BaseAlertDialog.Description>}
              {children}
            </div>
            <div className="mt-4 flex shrink-0 flex-wrap justify-end gap-2">
              <BaseAlertDialog.Close className="rounded-md border border-border bg-surface px-3 py-1.5 text-sm hover:bg-hover">{cancelLabel}</BaseAlertDialog.Close>
              {alternate && action(alternate.label, true, alternate.onConfirm)}
              {action(confirmLabel, danger, onConfirm)}
            </div>
          </HeldWhileClosing>
        </BaseAlertDialog.Popup>
      </BaseAlertDialog.Portal>
    </BaseAlertDialog.Root>
  )
}
