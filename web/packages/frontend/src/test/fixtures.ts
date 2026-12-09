import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider, type DefaultOptions } from '@tanstack/react-query'
import type { z } from 'zod'
import { ProviderQuotasSchema, type Session } from '@maudecode/talaria-web-contracts'

/** A writable, synthetic server session; each test supplies its own identity and transcript. */
export function sessionFixture(value: Partial<Session> & Pick<Session, 'session_id'>): Session {
  return {
    title: 'Navigation fixture', is_streaming: false, source_kind: 'webui', is_messaging_session: false,
    sort_ts: 0, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_rename: true, can_move: true,
    can_duplicate: true, can_share: true, ...value,
  }
}

/**
 * A parsed `/api/provider/quotas` answer from synthetic sources. Each source and window gets the freshness fields every
 * server read sets (TAL-1533) unless it names its own; `envelope` overrides the envelope's identity fields.
 */
export function providerQuotasFixture(sources: Record<string, unknown>[], envelope: Record<string, unknown> = {}): z.infer<typeof ProviderQuotasSchema> {
  return ProviderQuotasSchema.parse({
    version: 1, computed_at: '2030-01-01T00:00:00Z', scope_id: 'qscope_test', profile_id: 'default', active_provider: null, requested_source_id: null, missing_source: false, ...envelope,
    sources: sources.map((s) => ({ is_stale: s.status === 'stale', stale_since: null, ...s, windows: (s.windows as Record<string, unknown>[] | undefined)?.map((w) => ({ pace_needs_refresh: false, ...w })) })),
  })
}

/** TAL-1860: keydown init for both forms of a keystroke an IME owns; Safari's Enter after `compositionend` is the keyCode one. */
export const IME_ENTERS = [['isComposing', { isComposing: true }], ['keyCode 229', { keyCode: 229 }]] as const

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

/**
 * The only query client tests construct: a fresh one per call, with retries off. `queries` adds or overrides query
 * defaults for a test that depends on one (`staleTime`, `refetchOnWindowFocus`). The cache time stays TanStack's default:
 * tests seed data with `setQueryData` before anything observes it and read it back after unmount.
 */
export function testQueryClient(queries: DefaultOptions['queries'] = {}): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, ...queries }, mutations: { retry: false } } })
}

/** A render wrapper with its own `testQueryClient(queries)`, for components whose reads and writes go through queries. */
export function queryWrapper(queries: DefaultOptions['queries'] = {}) {
  const client = testQueryClient(queries)
  return ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
}
