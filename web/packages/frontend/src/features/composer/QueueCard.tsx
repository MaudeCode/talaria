import { useRef, useState, type ReactElement, type ReactNode, type FocusEvent, type KeyboardEvent, type PointerEvent } from 'react'
import { ArrowUp, GripVertical, Pencil, X, type LucideIcon } from 'lucide-react'
import { m } from '../../paraglide/messages.js'
import { changeQueue, type QueueChange, type QueueRow as Row } from './queue'
import type { OwnerActionRequest, OwnerAttachment } from '@maudecode/talaria-web-contracts'
import { isImeEnter } from '../../lib/isImeEnter'
import { randomHex } from '../../lib/randomHex'
import { Button } from '../../ui/Button'
import { ContextMenu, MenuItem } from '../../ui/Menu'

// The handle and Remove keep the composer's focus.
const keepFocus = (e: PointerEvent) => { e.preventDefault() }

/** One row action, defined once and rendered as both the row's button and its context menu item (TAL-1155). */
interface RowAction { label: string; run: () => void; Icon?: LucideIcon; help?: string | undefined; disabled?: boolean; busy?: boolean; keepsFocus?: boolean }

function RowActionButton({ action: { label, run, Icon, help, disabled = false, busy, keepsFocus } }: { action: RowAction }) {
  if (!Icon) return <Button variant="ghost" className="min-h-11 min-w-11 shrink-0" title={help} disabled={disabled} aria-busy={busy || undefined} onClick={run}>{label}</Button>
  return <button type="button" disabled={disabled} className="steer-action min-h-11 min-w-11 shrink-0" aria-label={label} title={label} onPointerDown={keepsFocus ? keepFocus : undefined} onClick={run}><Icon size={14} aria-hidden="true" /></button>
}

/** `row` with its actions on right-click and long-press; a row with none keeps the browser's menu. */
function QueueRow({ label, actions, row }: { label: string; actions: readonly RowAction[]; row: ReactElement }) {
  if (actions.length === 0) return row
  return <ContextMenu label={label} trigger={row}>{actions.map((action) => <MenuItem key={action.label} disabled={action.disabled ?? false} onClick={action.run}>{action.label}</MenuItem>)}</ContextMenu>
}

const cancelAction = (run: () => void): RowAction => ({ label: m.queued_cancel(), Icon: X, keepsFocus: true, run })

/**
 * TAL-562: the queued messages behind the composer's queue chip (TAL-1078), sent top to bottom when the turn ends. A row is edited in place,
 * removed, or moved by dragging its handle (Arrow Up/Down on the focused handle moves it too).
 */
export function QueueCard({ sessionId, queued: rows, onChange, admissions = [], onAdmissionAction, readOnly = false, rowLabel, rowStatus, ariaLabel }: { sessionId: string; ariaLabel?: string; readOnly?: boolean; rowLabel?: (id: string) => ReactNode; rowStatus?: (id: string) => ReactNode; queued: readonly Row[]; onChange: (change: QueueChange) => void; admissions?: OwnerAttachment['admissions'] | undefined; onAdmissionAction?: ((request: OwnerActionRequest) => Promise<void>) | undefined }) {
  const [editing, setEditing] = useState<string | null>(null)
  // Retry is executed by the server, so its own button stays busy until the server answers.
  const [retrying, setRetrying] = useState<ReadonlySet<string>>(new Set())
  const replacements = useRef(new Map<string, { text: string; submission_id: string }>())
  const discard = useRef(false)
  // A drag moves the row here; letting go sends the one move.
  const [drag, setDrag] = useState<Extract<QueueChange, { kind: 'move' }> | null>(null)
  const queued = drag ? changeQueue(rows, drag) : rows
  const label = ariaLabel ?? (admissions.length ? m.owner_inputs() : m.queued_count({ n: queued.length }))

  /** The change that puts `id` at row `to`; null when it is there, or `to` is no row. */
  const moveTo = (id: string, to: number): typeof drag => {
    const from = queued.findIndex((q) => q.id === id)
    if (from < 0 || to < 0 || to >= queued.length || to === from) return null
    return { kind: 'move', id, before_id: queued.filter((q) => q.id !== id)[to]?.id ?? null }
  }
  // The owner shows each action's result at once; ChatView reports a refusal and the row comes back.
  const runAdmission = async (request: OwnerActionRequest): Promise<boolean> => {
    if (!onAdmissionAction) return false
    try { await onAdmissionAction(request); return true }
    catch { return false }
  }
  // Enter and a click away save; Escape keeps the old text. An unconfirmed native edit keeps its draft and identity.
  const finishEdit = (id: string, e: FocusEvent<HTMLInputElement>, native: boolean) => {
    const text = e.currentTarget.value.trim()
    if (discard.current) { discard.current = false; setEditing(null); return }
    if (native && text) {
      let replacement = replacements.current.get(id)
      if (replacement?.text !== text) {
        replacement = { text, submission_id: randomHex() }
        replacements.current.set(id, replacement)
      }
      // The edit shows at once; an unconfirmed one keeps its request identity so a later save is the same submission.
      const sent = replacement
      void runAdmission({ session_id: sessionId, action: 'replace_queued', admission_id: id, ...sent }).then((ok) => { if (ok && replacements.current.get(id) === sent) replacements.current.delete(id) })
    } else if (!native && queued.some((q) => q.id === id && q.text !== text && (text || q.attachments.length))) onChange({ kind: 'edit', id, text })
    setEditing((current) => current === id ? null : current)
  }
  const editActions = (id: string, canEdit: boolean): RowAction[] => canEdit && editing !== id ? [{ label: m.queued_edit(), Icon: Pencil, run: () => { setEditing(id) } }] : []
  // Native and local rows share their editor, icon, focus behavior and accessible wording.
  const editableText = (id: string, text: string, native: boolean, edit: readonly RowAction[], suffix = '') => <>
    <div className={rowLabel ? 'flex min-w-0 flex-1 flex-col gap-0.5' : 'contents'}>
    {rowLabel?.(id)}
    {editing === id && !readOnly
      ? <input className="queue-card-input" aria-label={m.queued_edit()} defaultValue={text} autoFocus onBlur={(e) => { finishEdit(id, e, native) }} onKeyDown={onEditKey} />
      : <span className="queue-card-text truncate" title={text}>{text}{suffix}</span>}
    </div>
    {edit.map((action) => <RowActionButton key={action.label} action={action} />)}
  </>
  const onEditKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeEnter(e) || (e.key !== 'Enter' && e.key !== 'Escape')) return
    e.preventDefault()
    discard.current = e.key === 'Escape'
    e.currentTarget.blur()
  }
  const onHandleKey = (id: string, index: number, e: KeyboardEvent) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    e.preventDefault()
    const change = moveTo(id, e.key === 'ArrowUp' ? index - 1 : index + 1)
    if (change) onChange(change)
  }
  // The handle captures the pointer, so the row under it, wherever it is, says where the message goes.
  const onHandleMove = (id: string, e: PointerEvent) => {
    if (drag?.id !== id) return
    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-queue-index]')
    const change = over && moveTo(id, Number(over.dataset.queueIndex))
    if (change) setDrag(change)
  }
  const onHandleDrop = () => {
    if (drag && changeQueue(rows, drag).some((row, i) => row !== rows[i])) onChange(drag)
    setDrag(null)
  }

  return (
    <div className="queue-card flex min-w-0 flex-1 flex-col gap-0.5" role="region" aria-label={label}>
      <ol className="queue-card-list flex flex-col">
        {admissions.map((q) => {
          const edit = editActions(q.admission_id, q.actions.includes('edit'))
          // Steer and Cancel keep their place, then any recovery actions in the server's order.
          const rest: RowAction[] = [
            ...(q.actions.includes('steer') ? [{ label: m.composer_steer(), Icon: ArrowUp, run: () => { void runAdmission({ session_id: sessionId, action: 'steer_queued', admission_id: q.admission_id }) } }] : []),
            ...(q.actions.includes('cancel') ? [cancelAction(() => { void runAdmission({ session_id: sessionId, action: 'cancel', admission_id: q.admission_id }) })] : []),
            ...q.actions.flatMap((action): RowAction[] => {
              if (action === 'edit' || action === 'steer' || action === 'cancel') return []
              const pending = action === 'retry' && retrying.has(q.admission_id)
              return [{ label: action === 'retry' ? m.retry() : m.discard(), help: action === 'retry' ? m.owner_retry_help() : undefined, disabled: pending, busy: pending, run: () => {
                if (q.execution_generation === null) return
                const request = { session_id: sessionId, action, admission_id: q.admission_id, execution_generation: q.execution_generation }
                if (action !== 'retry') { void runAdmission(request); return }
                const id = q.admission_id
                setRetrying((ids) => new Set(ids).add(id))
                void runAdmission(request).finally(() => { setRetrying((ids) => { const next = new Set(ids); next.delete(id); return next }) })
              } }]
            }),
          ]
          return <QueueRow key={q.admission_id} label={q.text || label} actions={[...edit, ...rest]} row={
            <li className="queue-card-row">
              {editableText(q.admission_id, q.text ?? '', true, edit)}
              {q.status === 'unknown' && <span className="text-muted text-xs">{m.owner_outcome_unknown()}</span>}
              {rest.map((action) => <RowActionButton key={action.label} action={action} />)}
            </li>
          } />
        })}
        {queued.map((q, i) => {
          const edit = editActions(q.id, !readOnly)
          const rest = readOnly ? [] : [cancelAction(() => { onChange({ kind: 'remove', id: q.id }) })]
          return <QueueRow key={q.id} label={q.text || label} actions={[...edit, ...rest]} row={
            <li className="queue-card-row" data-queue-index={i}>
              {!readOnly && <button
                type="button" className="steer-action queue-card-handle min-h-11 min-w-11 shrink-0" aria-label={m.queued_reorder()} title={m.queued_reorder()}
                onPointerDown={(e) => { keepFocus(e); e.currentTarget.setPointerCapture(e.pointerId); setDrag({ kind: 'move', id: q.id, before_id: rows[i + 1]?.id ?? null }) }}
                onPointerMove={(e) => { onHandleMove(q.id, e) }}
                onPointerUp={onHandleDrop}
                onPointerCancel={() => { setDrag(null) }}
                // Holding the handle is the start of a drag, never the row's long-press.
                onTouchStart={(e) => { e.stopPropagation() }}
                onKeyDown={(e) => { onHandleKey(q.id, i, e) }}
              ><GripVertical size={14} aria-hidden="true" /></button>}
              {editableText(q.id, q.text, false, edit, q.attachments.length ? ` (+${String(q.attachments.length)})` : '')}
              {rowStatus?.(q.id)}
              {rest.map((action) => <RowActionButton key={action.label} action={action} />)}
            </li>
          } />
        })}
      </ol>
    </div>
  )
}
