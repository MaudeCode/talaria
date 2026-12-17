import { Undo2 } from 'lucide-react'
import type { SessionRow } from '@maudecode/talaria-web-contracts'
import * as api from '../../api/endpoints'
import { m } from '../../paraglide/messages.js'
import { dismissToast, showRichToast } from '../toast/toast'
import { showErrorToast } from '../toast/errorToast'
import { useResourceMutation } from './useResourceMutation'
import { getStreamContext, subscribeStreamContext } from '../../stream/connection'

const ARCHIVE_TOAST = 'session-archive'
/** The App's window (`SessionListViewModel.archiveUndo`, TAL-443). */
export const ARCHIVE_UNDO_MS = 5000
let offers = 0
let retire: (() => void) | undefined

/**
 * The archive toast for `rows`; its Undo (or ⌘Z / Ctrl+Z) dismisses it and runs `undo` while it shows. A profile, auth
 * or server switch retires the offer, so an Undo never writes the previous context's chats into the new one.
 */
function showArchiveToast(rows: readonly SessionRow[], undo: () => void) {
  retire?.()
  const context = getStreamContext()
  const stop = subscribeStreamContext(() => { if (getStreamContext() !== context) { stop(); dismissToast(ARCHIVE_TOAST) } })
  retire = stop
  showRichToast({
    id: ARCHIVE_TOAST,
    revision: String(++offers),
    text: rows.length === 1 ? m.session_archived() : m.session_batch_archived({ a0: rows.length }),
    ttl: ARCHIVE_UNDO_MS,
    kind: 'info',
    dismissible: false,
    actions: [{ id: 'undo', label: m.session_archive_undo(), style: 'default', icon: <Undo2 aria-hidden="true" />, shortcut: 'z', onSelect: () => { stop(); dismissToast(ARCHIVE_TOAST); if (getStreamContext() === context) undo() } }],
  })
}

/**
 * TAL-3252: archive or restore one chat. A confirmed archive shows the archive toast, whose Undo restores it for 5 s;
 * `offerUndo` gives a bulk archive the same toast for every chat it archived. A restore brings the row back at once,
 * even after the server's list has dropped it, and a refusal rolls it back with the error toast.
 */
export function useSessionArchive() {
  const archive = useResourceMutation({
    resource: ({ row }: { row: SessionRow; archived: boolean }) => `session:${row.session_id}`,
    effect: ({ row, archived }) => ({ fields: { archived }, ...(archived ? {} : { row: { ...row, archived } }) }),
    mutationFn: ({ row, archived }) => api.archiveSession(row.session_id, archived),
    onSuccess: (_, { row, archived }) => { if (archived) offerUndo([row]) },
    onError: (e) => showErrorToast(e, m.session_archive_failed()),
  })
  function offerUndo(rows: readonly SessionRow[]) {
    showArchiveToast(rows, () => { for (const row of rows) archive.mutate({ row, archived: false }) })
  }
  return { mutate: (row: SessionRow, archived: boolean) => archive.mutate({ row, archived }), offerUndo }
}
