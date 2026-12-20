import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Download, RefreshCw } from 'lucide-react'
import type { FileAccessErrorKind } from '@maudecode/talaria-web-contracts'
import { m } from '../../paraglide/messages.js'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { IconButton, iconButtonClass } from '../../ui/Button'
import { ErrorState, LoadingState } from '../../ui/States'
import { Tooltip } from '../../ui/Tooltip'

/**
 * TAL-2652: a media element's load failure, explained by the server. The error event carries no status, so the element's
 * own URL goes to the server's access verdict, the decision its byte route applies. Only that URL and load attempt has
 * failed: another file or session has another URL, and a workspace or profile switch remounts the page that holds it. A
 * retry loads the element again and asks again if it fails again. Unmounting cancels a verdict still in flight.
 */
export function useMediaFailure(url: string) {
  const [failed, setFailed] = useState<{ url: string; attempt: number } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const isFailed = failed?.url === url && failed.attempt === attempt
  const verdict = useQuery({
    queryKey: keys.files.access(url, attempt),
    queryFn: ({ signal }) => api.fileAccess(url, signal),
    enabled: isFailed,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
  })
  return {
    /** The verdict once the element at `url` failed; null while it has not. */
    verdict: isFailed ? verdict : null,
    /** Remounts the element under a new key so the browser loads it again. */
    key: attempt,
    onError: () => setFailed({ url, attempt }),
    retry: () => setAttempt((n) => n + 1),
  }
}
export type MediaFailureState = ReturnType<typeof useMediaFailure>

/** A file the server refuses, in words that say what to do; the same alert for a failed read and a failed load. */
export function FileAccessErrorState({ kind, name, onRetry }: { kind: FileAccessErrorKind; name: string; onRetry: () => void }) {
  return (
    <ErrorState onRetry={onRetry}>
      <span className="break-words">{kind === 'forbidden' ? m.file_access_forbidden({ name }) : m.file_access_not_found({ name })}</span>
    </ErrorState>
  )
}

/**
 * What replaces a failed media element: the server's refusal with no byte action, or, for a file the server serves that
 * the browser could not decode, that fact and the download the server allows when `downloadHref` is given.
 */
export function MediaFailure({ name, failure, downloadHref }: { name: string; failure: MediaFailureState; downloadHref?: string }) {
  const { verdict } = failure
  if (!verdict) return null
  if (verdict.isPending) return <LoadingState compact />
  if (verdict.isError) return <ErrorState error={verdict.error} onRetry={failure.retry} />
  if (verdict.data.access_error) return <FileAccessErrorState kind={verdict.data.access_error} name={name} onRetry={failure.retry} />
  const label = m.ws_panel_download_file({ name })
  return (
    <div className="flex items-center gap-2 text-xs text-muted">
      <span className="min-w-0 break-words">{m.media_unplayable({ name })}</span>
      <IconButton label={m.retry()} className="h-7 w-7" onClick={failure.retry}><RefreshCw size={14} aria-hidden="true" /></IconButton>
      {downloadHref && verdict.data.download_allowed && (
        <Tooltip label={label}><a className={iconButtonClass('ghost', 'h-7 w-7')} href={downloadHref} download aria-label={label}><Download aria-hidden="true" /></a></Tooltip>
      )}
    </div>
  )
}
