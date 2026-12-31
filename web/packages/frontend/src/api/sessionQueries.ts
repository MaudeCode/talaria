import type { QueryClient } from '@tanstack/react-query'
import { TRANSCRIPT_WINDOW } from '@maudecode/talaria-web-contracts'
import * as api from './endpoints'

/** The sidebar's rows: every list and search read. */
export const isSessionListKey = ([root, kind]: readonly unknown[]): boolean => root === 'sessions' && (kind === 'list' || kind === 'search')

/**
 * Extend the sidebar's scoped refresh to mutations and streams; other sessions keep their cached queries.
 * `list: false` leaves the sidebar rows to the stream's paced refresh (TAL-2261).
 */
export function invalidateSessionQueries(qc: QueryClient, sessionId?: string | null, { detail = true, list = true } = {}): Promise<void> {
  return qc.invalidateQueries({ predicate: ({ queryKey }) => {
    const [root, kind, id] = queryKey
    return (list && isSessionListKey(queryKey)) || (root === 'sessions' && !!sessionId && id === sessionId && (detail || kind !== 'detail'))
  } })
}

/** The newest window of a chat, which its `detail` query holds. Every read that writes there is this one: a whole transcript would render at once and drop the loaded pages (TAL-3606). */
export const fetchTranscriptWindow = (sessionId: string, signal?: AbortSignal) => api.fetchSession(sessionId, { messages: true, msg_limit: TRANSCRIPT_WINDOW }, signal)
