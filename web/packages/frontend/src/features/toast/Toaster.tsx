import { X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { dismissToast, useToasts, type ToastAction } from './toast'
import { cn } from '../../ui/cn'
import { IconButton } from '../../ui/Button'
import { inTextField } from '../../shell/useShortcuts'

/** An icon action sits beside the text; a labelled one goes in the row below it. */
const beside = (action: ToastAction) => action.icon !== undefined

export function Toaster() {
  const toasts = useToasts()
  // A shown toast's action shortcut (⌘ or Ctrl plus its key) runs the newest such action; typing keeps the key.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.defaultPrevented || inTextField(e.target)) return
      const action = toasts.filter((t) => t.visible).flatMap((t) => t.actions).findLast((a) => a.shortcut === e.key.toLowerCase())
      if (!action) return
      e.preventDefault()
      void action.onSelect()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [toasts])
  return (
    <div className="pointer-events-none fixed left-1/2 top-[max(18px,env(safe-area-inset-top,0px))] z-[1400] w-[min(92%,460px)] -translate-x-1/2 max-[641px]:top-[calc(60px+env(safe-area-inset-top,0px))]" role="status" aria-live="polite" aria-atomic="false">
      {toasts.map((t) => (
        <div key={t.id} className="notification-toast-room" data-visible={String(t.visible)}>
          <div className="notification-toast-slot">
            <div className="notification-toast pointer-events-auto text-sm text-text" role={t.kind === 'error' ? 'alert' : undefined}>
              <span
                className={cn(
                  'notification-toast-surface rounded-xl border bg-surface shadow-md',
                  t.kind === 'error' ? 'border-error/60' : t.kind === 'warning' ? 'border-warning/60' : 'border-border',
                )}
                aria-hidden="true"
              />
              <div className="notification-toast-content px-[17px] py-[13px]">
                <div className={cn('flex gap-3', t.actions.some(beside) ? 'items-center' : 'items-start')}>
                  {t.onBodySelect ? <button type="button" className="min-w-0 flex-1 rounded-md border-0 bg-transparent p-0 text-left transition-transform active:scale-[.995]" aria-label={t.bodyLabel ?? t.title ?? t.text} onClick={() => { void t.onBodySelect?.() }}>
                    {t.title && <p className="font-semibold text-strong">{t.title}</p>}
                    <p className={cn('leading-5 text-text', t.title && 'mt-0.5 text-muted')}>{t.text}</p>
                  </button> : <div className="min-w-0 flex-1">
                    {t.title && <p className="font-semibold text-strong">{t.title}</p>}
                    <p className={cn('leading-5 text-text', t.title && 'mt-0.5 text-muted')}>{t.text}</p>
                  </div>}
                  {t.actions.filter(beside).map((action) => <ToastActionButton key={action.id} action={action} />)}
                  {t.dismissible && <button type="button" className="-mr-1 -mt-1 flex size-8 shrink-0 items-center justify-center rounded-lg border-0 bg-transparent text-muted hover:bg-hover hover:text-text" aria-label="Dismiss" onClick={() => dismissToast(t.id, 'manual')}><X size={16} aria-hidden="true" /></button>}
                </div>
                {t.actions.some((action) => !beside(action)) && <div className="mt-3 flex justify-end gap-2">{t.actions.filter((action) => !beside(action)).map((action) => <ToastActionButton key={action.id} action={action} />)}</div>}
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}

function ToastActionButton({ action }: { action: ToastAction }) {
  const [pending, setPending] = useState(false)
  const select = () => { setPending(true); void Promise.resolve(action.onSelect()).finally(() => setPending(false)) }
  // An icon action sits beside the text, centred on it, and overhangs the padding only as far as a touch target needs.
  if (beside(action)) return <IconButton variant="default" className="-my-1.5 pointer-coarse:-my-2" label={action.label} disabled={pending} onClick={select}>{action.icon}</IconButton>
  return <button
    type="button"
    className={cn('inline-flex min-w-24 items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-[transform,background,color] active:scale-[.97] disabled:cursor-wait disabled:opacity-75', action.style === 'primary' ? 'border-accent bg-accent text-accent-fg' : action.style === 'destructive' ? 'border-error bg-error text-white' : 'border-border bg-transparent text-text hover:bg-hover')}
    disabled={pending}
    onClick={select}
  >
    {action.label}
  </button>
}
