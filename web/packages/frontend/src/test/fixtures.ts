import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider, type DefaultOptions } from '@tanstack/react-query'
import type { ActivityScene, Message, Session, UpdateTargetSchema } from '@maudecode/talaria-web-contracts'
import type { z } from 'zod'

/** A writable, synthetic server session; each test supplies its own identity and transcript, which pages as the server's do. */
export function sessionFixture(value: Partial<Session> & Pick<Session, 'session_id'>): Session {
  const { messages, _messages_offset: offset = 0 } = value
  return {
    ...(messages ? { first_id: messages[0]?.message_id ?? null, last_id: messages.at(-1)?.message_id ?? null, has_older: offset > 0 } : {}),
    title: 'Navigation fixture', is_streaming: false, source_kind: 'webui', is_messaging_session: false,
    sort_ts: 0, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_rename: true, can_move: true,
    can_duplicate: true, can_share: true, ...value,
  }
}

/** A settled turn's activity scene with no activity: the reply is its final answer. */
const answerScene = (text: string, extra: Partial<ActivityScene> = {}): ActivityScene =>
  ({ version: 'activity_scene_v1', activity_rows: [], final_answer: text, terminal_state: 'completed', ...extra })

/** Plain question and answer rows as the server sends a settled chat: each user row opens a turn, and each answer carries its turn's scene. */
export function answeredTurns(messages: Message[]): Message[] {
  let turn = ''
  return messages.map((message, index) => {
    if (message.role === 'user') turn = `turn-${String(index)}`
    if (message.role !== 'assistant') return { ...message, _turn_id: turn }
    return { ...message, _turn_id: turn, _anchor_activity_scene: answerScene(typeof message.content === 'string' ? message.content : '') }
  })
}

/** A server-decided update target (TAL-559): the raw check fields plus the server's state and apply availability. */
type UpdateTarget = z.infer<typeof UpdateTargetSchema>
export const updateTarget = (state: UpdateTarget['state'], availability: UpdateTarget['availability'], fields: Record<string, unknown> = {}): UpdateTarget =>
  ({ availability, can_apply: false, installed_unverified: false, manual_link: false, target_version: null, summary_available: false, versions: [], folded_count: 0, ...fields, state })

export const upToDateTarget = (fields: Record<string, unknown> = {}) => updateTarget('up_to_date', 'up_to_date', { behind: 0, ...fields })
export const behindTarget = (behind: number, fields: Record<string, unknown> = {}) => updateTarget('commits_behind', 'available', { behind, can_apply: true, summary_available: true, ...fields })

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
