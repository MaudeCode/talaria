import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { MessageQueue, QueuedMessage } from '@maudecode/talaria-web-contracts'
import shared from '../../../../../../contracts/fixtures/message-queue.json'
import { ApiError } from '../../schemas/common'
import { deferred, queryWrapper, sessionFixture } from '../../test/fixtures'
import { useQueryClient } from '@tanstack/react-query'

vi.mock(import('../../api/endpoints'), async (original) => ({ ...await original(), fetchMessageQueue: vi.fn(), queueMessage: vi.fn(), editQueuedMessage: vi.fn(), moveQueuedMessage: vi.fn(), removeQueuedMessage: vi.fn() }))
import * as api from '../../api/endpoints'
import { onReturnToComposer } from './composerReturn'
import { receiveQueue, useMessageQueue, writeQueue } from './queue'

const sid = 'queue-chat'
const id = (n: number) => `00000000-0000-4000-8000-00000000000${String(n)}`
const message = (n: number, text: string, interrupt = false): QueuedMessage => ({ id: id(n), request_id: id(n), text, attachments: [], interrupt })
const queue = (revision: number, entries: QueuedMessage[], refused: MessageQueue['refused'] = null): MessageQueue => ({ revision, entries, refused })
const answer = (value: MessageQueue) => ({ session_id: sid, queue: value })
const refusal = () => new ApiError({ kind: 'http', status: 409, path: '/api/chat/queue/edit', message: 'This message was already sent or removed' })

function openChat(message_queue?: MessageQueue) {
  const view = renderHook(({ message_queue }: { message_queue: MessageQueue | undefined }) => {
    const qc = useQueryClient()
    return { qc, ...useMessageQueue(sessionFixture({ session_id: sid, ...(message_queue ? { message_queue } : {}) })) }
  }, { wrapper: queryWrapper(), initialProps: { message_queue } })
  return { ...view, qc: view.result.current.qc, texts: () => view.result.current.queued.map((entry) => entry.text) }
}
beforeEach(() => { vi.clearAllMocks() })

it('shows each change at once and sends them in order, then shows what the server holds', async () => {
  const chat = openChat(queue(1, [message(1, 'first'), message(2, 'second')]))
  const added = deferred<ReturnType<typeof answer>>()
  vi.mocked(api.queueMessage).mockReturnValue(added.promise)
  vi.mocked(api.moveQueuedMessage).mockResolvedValue(answer(queue(3, [message(2, 'second'), message(3, 'now', true), message(1, 'first')])))
  vi.mocked(api.editQueuedMessage).mockResolvedValue(answer(queue(4, [message(2, 'second'), message(3, 'now', true), message(1, 'edited')])))
  vi.mocked(api.removeQueuedMessage).mockResolvedValue(answer(queue(5, [message(3, 'now', true), message(1, 'edited elsewhere')])))
  let writes!: Promise<boolean[]>
  act(() => {
    writes = Promise.all([
      writeQueue(chat.qc, sid, { kind: 'add', entry: message(3, 'now', true) }), writeQueue(chat.qc, sid, { kind: 'move', id: id(2), before_id: id(3) }),
      writeQueue(chat.qc, sid, { kind: 'edit', id: id(1), text: 'edited' }), writeQueue(chat.qc, sid, { kind: 'remove', id: id(2) }),
    ])
  })
  await waitFor(() => { expect(chat.texts()).toEqual(['now', 'edited']) })
  expect(api.moveQueuedMessage).not.toHaveBeenCalled()
  await act(async () => { added.resolve(answer(queue(2, [message(3, 'now', true), message(1, 'first'), message(2, 'second')]))); expect(await writes).toEqual([true, true, true, true]) })
  await waitFor(() => { expect(chat.texts()).toEqual(['now', 'edited elsewhere']) })
  expect(api.moveQueuedMessage).toHaveBeenCalledWith({ session_id: sid, id: id(2), before_id: id(3) })
})

it('undoes a refused change and gives a refused message back to the composer', async () => {
  const chat = openChat(queue(1, [message(1, 'first')]))
  const returned = vi.fn()
  const stop = onReturnToComposer(sid, returned)
  vi.mocked(api.editQueuedMessage).mockRejectedValue(refusal())
  vi.mocked(api.queueMessage).mockRejectedValue(refusal())
  vi.mocked(api.fetchMessageQueue).mockResolvedValue(answer(queue(2, [])))
  await act(async () => { expect(await writeQueue(chat.qc, sid, { kind: 'add', entry: message(2, 'refused') })).toBe(false) })
  expect(returned).toHaveBeenCalledExactlyOnceWith('refused', 'return', [])
  await act(async () => { expect(await writeQueue(chat.qc, sid, { kind: 'edit', id: id(1), text: 'too late' })).toBe(false) })
  // The edit was refused because the message had been sent, so the reread shows it gone.
  await waitFor(() => { expect(chat.texts()).toEqual([]) })
  expect(api.queueMessage).toHaveBeenCalledOnce()
  expect(localStorage).toHaveLength(0)
  stop()
})

it('adds a message again under its own id until the server answers', async () => {
  const chat = openChat()
  vi.useFakeTimers()
  try {
    vi.mocked(api.queueMessage).mockRejectedValueOnce(new ApiError({ kind: 'network', path: '/api/chat/queue/add', message: 'Lost' })).mockResolvedValue(answer(queue(1, [message(1, 'once')])))
    let accepted!: Promise<boolean>
    await act(async () => { accepted = writeQueue(chat.qc, sid, { kind: 'add', entry: message(1, 'once') }); await vi.runAllTimersAsync() })
    expect(await accepted).toBe(true)
    expect(vi.mocked(api.queueMessage).mock.calls.map(([body]) => body.request_id)).toEqual([id(1), id(1)])
    expect(chat.texts()).toEqual(['once'])
  } finally { vi.useRealTimers() }
})

it('keeps the newest queue whichever way it arrives, and names why its next message was refused', async () => {
  const { refused, empty } = shared as unknown as Record<'refused' | 'empty', { queue: MessageQueue }>
  const chat = openChat(queue(1, [message(1, 'first')]))
  act(() => { receiveQueue(chat.qc, sid, refused.queue) })
  await waitFor(() => { expect(chat.texts()).toEqual(['Then summarize what changed']) })
  expect(chat.result.current.refused).toBe('Git is working in this workspace')
  // A chat read that began before that event carries the older queue.
  chat.rerender({ message_queue: queue(2, [message(1, 'first'), message(2, 'second')]) })
  expect(chat.texts()).toEqual(['Then summarize what changed'])
  chat.rerender({ message_queue: empty.queue })
  expect(chat.texts()).toEqual([])
  expect(chat.result.current.refused).toBeNull()
})

it('moves a queue an older Web kept in this browser to the server, once and in order', async () => {
  const file = { filename: 'a.png', path: '/u/a.png', size: 1, mime: 'image/png', rollback_token: 'tok-a' }
  localStorage.setItem(`hermes-queue:${sid}`, JSON.stringify([
    { id: 'old-1', text: 'urgent', attachments: [], interrupt: true, request: { profile: 'default', request_id: id(1) } },
    { id: 'old-2', text: 'with a file', attachments: [file], request: { profile: 'default', model: 'synthetic' } },
  ]))
  const sent: QueuedMessage[] = []
  vi.mocked(api.queueMessage).mockImplementation(({ request_id, text, attachments = [], interrupt = false }) => { sent.push({ id: request_id, request_id, text, attachments, interrupt }); return Promise.resolve(answer(queue(sent.length, [...sent]))) })
  const chat = openChat()
  await waitFor(() => { expect(sent).toHaveLength(2) })
  expect(sent).toEqual([{ ...message(1, 'urgent', true) }, { id: expect.any(String), request_id: expect.stringMatching(/^[0-9a-f-]{36}$/), text: 'with a file', attachments: [file], interrupt: false }])
  await waitFor(() => { expect(localStorage).toHaveLength(0) })
  expect(chat.texts()).toEqual(['urgent', 'with a file'])
  chat.unmount()
  openChat()
  expect(api.queueMessage).toHaveBeenCalledTimes(2)
})
