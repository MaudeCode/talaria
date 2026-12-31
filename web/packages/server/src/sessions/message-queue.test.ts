/** TAL-3609: a chat's queued messages live on the server, which sends each one once when the turn settles. */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { MessageQueueResponseSchema, SessionSchema, SessionStreamEventSchema, type MessageQueue, type MessageQueueResponse } from '@maudecode/talaria-web-contracts'
import { FakeSidecar } from '../sidecar/fake.js'
import { admission, attached, bootOwnerAttachment, sid as ownerSid, snapshot } from '../test/gateway-owner.js'
import { bootTestServer, chatResult, json, post, type TestServer } from '../test/harness.js'
import { settler } from '../test/turns.js'
import { str } from '../util.js'
import { messageQueueView } from './session.js'

type Row = Record<string, unknown>

describe('queued messages', () => {
  const sidecar = new FakeSidecar()
  let s: TestServer
  let prompts: string[] = []
  let release: () => void = () => undefined
  let settle: () => Promise<void>
  beforeAll(async () => {
    s = await bootTestServer({ sidecar })
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    // A prompt that says "hold" waits for `release` or a Stop; any other ends at once.
    sidecar.respond('chat.start', (params, _emit, opts) => {
      const prompt = str(params.user_message)
      prompts.push(prompt)
      const rows = [{ role: 'user', content: prompt }, { role: 'assistant', content: `answer to ${prompt}` }]
      if (!prompt.includes('hold')) return chatResult(rows)
      return new Promise((resolve) => {
        release = () => { resolve(chatResult(rows)) }
        opts.signal?.addEventListener('abort', () => { resolve(chatResult(rows.slice(0, 1), { status: 'cancelled' })) })
      })
    })
  })
  afterEach(() => { vi.restoreAllMocks() })
  afterAll(() => s.close())

  /** A chat whose first turn runs until `release`. */
  const busyChat = async (server = s): Promise<{ sid: string; stream: string }> => {
    prompts = []
    settle = settler(server)
    const sid = str(((await json(await post(server, '/api/session/new'))).session as Row).session_id)
    const stream = str((await json(await post(server, '/api/chat/start', { session_id: sid, message: 'hold first' }))).stream_id)
    await vi.waitFor(() => { expect(prompts).toEqual(['hold first']) })
    return { sid, stream }
  }
  const call = (action: string, body: Row, server = s) => post(server, `/api/chat/queue/${action}`, body)
  const add = (sid: string, text: string, extra: Row = {}, server = s) => call('add', { session_id: sid, request_id: randomUUID(), text, ...extra }, server)
  const queueOf = async (response: Response): Promise<MessageQueue> => { expect(response.status).toBe(200); return MessageQueueResponseSchema.parse(await response.json()).queue }
  const texts = (queue: MessageQueue | undefined): string[] => (queue?.entries ?? []).map((entry) => entry.text)
  const session = async (sid: string, server = s) => SessionSchema.parse((await json(await server.get(`/api/session?session_id=${sid}`))).session)
  const finish = async (): Promise<void> => { release(); await settle() }
  const restarted = () => bootTestServer({ sidecar, env: { HERMES_HOME: s.state, TALARIA_WEB_STATE_DIR: s.state, TALARIA_WEB_DEFAULT_WORKSPACE: s.workspace } })

  it('sends the messages queued during a turn in order, each once, with no client connected', async () => {
    const { sid } = await busyChat()
    const ids = [randomUUID(), randomUUID()]
    await add(sid, 'second', { request_id: ids[0] })
    await add(sid, 'third', { request_id: ids[1] })
    // An add repeated after a lost reply is the same message, waiting or sent.
    await add(sid, 'third', { request_id: ids[1] })
    await finish()
    expect(prompts).toEqual(['hold first', 'second', 'third'])
    await add(sid, 'second', { request_id: ids[0] })
    await settle()
    expect(prompts).toEqual(['hold first', 'second', 'third'])
    const settled = await session(sid)
    expect(settled.messages!.filter((m) => m.role === 'user').slice(1)).toMatchObject([{ content: 'second', request_id: ids[0] }, { content: 'third', request_id: ids[1] }])
    expect(settled.message_queue).toMatchObject({ entries: [], refused: null })
  })

  it('sends a message once when the server restarts between the settled turn and its send', async () => {
    const first = await restarted()
    const { sid } = await busyChat(first)
    await add(sid, 'after the restart', {}, first)
    // The server stops before the settling turn can send it.
    await first.deps.messageQueues.close()
    await finish()
    await first.close()
    expect(prompts).toEqual(['hold first'])
    for (const boot of ['next', 'one after']) {
      const after = await restarted()
      try {
        await after.deps.messageQueues.start()
        await settler(after)()
        expect(prompts, `the ${boot} server`).toEqual(['hold first', 'after the restart'])
        expect(texts((await session(sid, after)).message_queue)).toEqual([])
      } finally { await after.close() }
    }
  })

  it('keeps both of two messages added at the same time', async () => {
    const { sid } = await busyChat()
    await Promise.all([add(sid, 'one'), add(sid, 'other')])
    expect(texts((await session(sid)).message_queue).sort()).toEqual(['one', 'other'])
    await finish()
    expect(prompts.slice(1).sort()).toEqual(['one', 'other'])
  })

  it('edits, moves and removes a waiting message, and refuses to change one that was sent', async () => {
    const { sid } = await busyChat()
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()]
    for (const [request_id, text] of [[a, 'a'], [b, 'b'], [c, 'c']]) await add(sid, text!, { request_id })
    const rollback = vi.spyOn(s.deps.uploads, 'rollback').mockResolvedValue({ ok: true, rolled_back: 1, failed: 0 })
    const file = randomUUID()
    await add(sid, 'with a file', { request_id: file, attachments: [{ name: 'note.txt', path: `${s.workspace}/note.txt`, rollback_token: 'receipt' }] })
    // At the same time, so each applies to the queue the others left.
    const changes = await Promise.all([
      call('edit', { session_id: sid, id: b, text: 'b edited' }), call('move', { session_id: sid, id: c, before_id: a }), call('remove', { session_id: sid, id: file }),
    ])
    expect(changes.map((r) => r.status)).toEqual([200, 200, 200])
    expect(rollback).toHaveBeenCalledWith(sid, ['receipt'])
    expect(texts(await queueOf(await s.get(`/api/chat/queue?session_id=${sid}`)))).toEqual(['c', 'a', 'b edited'])
    expect((await call('edit', { session_id: sid, id: a, text: '  ' })).status).toBe(400)
    await finish()
    expect(prompts).toEqual(['hold first', 'c', 'a', 'b edited'])
    for (const [action, body] of [['edit', { text: 'too late' }], ['move', { before_id: null }], ['remove', {}]] as const) expect((await call(action, { session_id: sid, id: a, ...body })).status).toBe(409)
    expect(prompts).toHaveLength(4)
  })

  it.each([
    ['is refused', 'Git', () => vi.spyOn(s.deps.git, 'workspaceBusy').mockReturnValue(true)],
    ['cannot be saved', 'could not be sent', (sid: string) => {
      const save = s.deps.sessionStore.save.bind(s.deps.sessionStore)
      return vi.spyOn(s.deps.sessionStore, 'save').mockImplementation((session, opts) => session.session_id === sid && session.active_stream_id && session.pending_user_message === 'second' ? Promise.reject(new Error('synthetic full disk')) : save(session, opts))
    }],
  ])('keeps the queue and says why when a start %s, then sends it on Retry', async (_name, reason, refuse) => {
    const { sid } = await busyChat()
    const second = randomUUID()
    await add(sid, 'second', { request_id: second })
    await add(sid, 'third')
    const refusal = refuse(sid)
    await finish()
    expect(prompts).toEqual(['hold first'])
    const kept = (await session(sid)).message_queue
    expect(texts(kept)).toEqual(['second', 'third'])
    expect(kept!.refused).toEqual({ entry_id: second, reason: expect.stringContaining(reason) as string })
    refusal.mockRestore()
    // Reading the chat is no reason to try again.
    await settle()
    expect(prompts).toEqual(['hold first'])
    const retried = await queueOf(await call('retry', { session_id: sid }))
    expect(retried.refused).toBeNull()
    expect(texts(retried)).not.toContain('second')
    await settle()
    expect(prompts).toEqual(['hold first', 'second', 'third'])
  })

  it('tries a message once when a turn settles, though what refused it clears right after', async () => {
    const { sid } = await busyChat()
    await add(sid, 'second')
    const busy = vi.spyOn(s.deps.git, 'workspaceBusy').mockReturnValue(true)
    const emit = s.deps.channels.emit.bind(s.deps.channels)
    vi.spyOn(s.deps.channels, 'emit').mockImplementation((...args) => { if (args[1] === 'message_queue') busy.mockReturnValue(false); return emit(...args) })
    await finish()
    expect(prompts).toEqual(['hold first'])
    const kept = (await session(sid)).message_queue!
    expect(kept).toMatchObject({ entries: [{ text: 'second' }], refused: { reason: expect.stringContaining('Git') as string } })
    await queueOf(await call('remove', { session_id: sid, id: kept.entries[0]!.id }))
  })

  /** Another client takes the chat over between the next turn's admission and the Agent's start; `during` runs in between. */
  const takeOver = (during: () => Promise<unknown>): (() => void) => {
    let owned: { mockRestore: () => void } | undefined
    vi.spyOn(s.deps.sessions, 'waitForSessionOpen').mockImplementationOnce(async () => {
      await during()
      owned = vi.spyOn(s.deps.sessions, 'readOnlyReason').mockResolvedValue('Another client owns this chat')
    })
    return () => { owned!.mockRestore() }
  }

  it('puts a message back when its turn is refused after another was queued behind it', async () => {
    const { sid } = await busyChat()
    await add(sid, 'second')
    const giveBack = takeOver(async () => { expect(texts(await queueOf(await add(sid, 'third')))).toEqual(['third']) })
    await finish()
    giveBack()
    const kept = (await session(sid)).message_queue!
    expect(texts(kept)).toEqual(['second', 'third'])
    expect(kept.refused).toEqual({ entry_id: kept.entries[0]!.id, reason: 'Another client owns this chat' })
    await queueOf(await call('retry', { session_id: sid }))
    await settle()
    expect(prompts).toEqual(['hold first', 'second', 'third'])
  })

  it('sends a message whose turn was refused when the server starts again', async () => {
    const { sid } = await busyChat()
    await add(sid, 'only')
    const giveBack = takeOver(() => Promise.resolve())
    await finish()
    giveBack()
    expect(texts((await session(sid)).message_queue)).toEqual(['only'])
    await s.deps.messageQueues.start()
    await settle()
    expect(prompts).toEqual(['hold first', 'only'])
  })

  it('does not blame a waiting message for the refusal of a turn sent another way', async () => {
    const { sid } = await busyChat()
    await finish()
    const refuse = vi.spyOn(s.deps.messageQueues, 'refuse')
    const giveBack = takeOver(() => add(sid, 'waiting'))
    // The chat is free again once the refused turn has ended.
    refuse.mockImplementationOnce((...args) => { giveBack(); refuse.mockRestore(); return s.deps.messageQueues.refuse(...args) })
    await post(s, '/api/chat/start', { session_id: sid, message: 'sent directly' })
    await settle()
    expect(prompts).toEqual(['hold first', 'waiting'])
    expect((await session(sid)).message_queue).toMatchObject({ entries: [], refused: null })
  })

  it('numbers a change above one it showed but could not save, after a crash too', async () => {
    const crashed = await restarted()
    try {
      const { sid } = await busyChat(crashed)
      await finish()
      vi.spyOn(crashed.deps.sessionStore, 'save').mockRejectedValueOnce(new Error('disk full'))
      expect((await add(sid, 'unsaved', {}, crashed)).status).toBe(500)
      const shown = (await queueOf(await crashed.get(`/api/chat/queue?session_id=${sid}`))).revision
      expect((await queueOf(await add(sid, 'saved'))).revision).toBeGreaterThan(shown)
      await settler(s)()
    } finally { await crashed.close() }
  })

  it('closes without waiting for a message still being prepared, which stays queued', async () => {
    const server = await restarted()
    const { sid } = await busyChat(server)
    await add(sid, 'still preparing', {}, server)
    const preparing = vi.spyOn(server.deps.profiles, 'beginWrite').mockReturnValue(new Promise(() => undefined))
    release()
    await vi.waitFor(() => { expect(preparing).toHaveBeenCalled() })
    await server.deps.messageQueues.close()
    expect(texts((await session(sid, server)).message_queue)).toEqual(['still preparing'])
    vi.restoreAllMocks()
    await server.close()
  })

  it('sends interrupts first, in their own order, once the turn they stop has ended', async () => {
    const { sid, stream } = await busyChat()
    await add(sid, 'ordinary')
    await add(sid, 'first interrupt', { interrupt: true })
    const queue = await queueOf(await add(sid, 'second interrupt', { interrupt: true }))
    expect(queue.entries.map((entry) => [entry.text, entry.interrupt])).toEqual([['first interrupt', true], ['second interrupt', true], ['ordinary', false]])
    await s.get(`/api/chat/cancel?stream_id=${stream}`)
    await settle()
    expect(prompts).toEqual(['hold first', 'first interrupt', 'second interrupt', 'ordinary'])
  })

  it('shows every viewer one queue, without what the server keeps for itself', async () => {
    const { sid } = await busyChat()
    const before = (await session(sid)).message_queue
    const viewers = [0, 1].map(() => s.sse(`/api/session/stream?session_id=${sid}`, (frame) => frame.event === 'message_queue'))
    await vi.waitFor(() => { expect(s.deps.channels.subscriberCount(sid)).toBe(2) })
    const added = await queueOf(await add(sid, 'seen by both', { attachments: [{ name: 'plan.png', path: `${s.workspace}/plan.png`, mime: 'image/png', rollback_token: 'receipt' }] }))
    for (const frames of await Promise.all(viewers)) expect(SessionStreamEventSchema.parse(frames.at(-1))).toEqual({ event: 'message_queue', data: { session_id: sid, queue: added } })
    // A viewer that connects later is told too.
    const late = await s.sse(`/api/session/stream?session_id=${sid}`, (frame) => frame.event === 'message_queue')
    expect(late.at(-1)).toMatchObject({ data: { queue: added } })
    expect(before?.revision ?? 0).toBeLessThan(added.revision)
    const shown = await session(sid)
    expect(shown.message_queue).toEqual(added)
    expect(Object.keys(added.entries[0]!).sort()).toEqual(['attachments', 'id', 'interrupt', 'request_id', 'text'])
    expect(added.entries[0]!.attachments).toEqual([{ name: 'plan.png', path: `${s.workspace}/plan.png`, mime: 'image/png', kind: 'image' }])
    const exported = JSON.parse(await (await s.get(`/api/session/export?session_id=${sid}`)).text()) as Row
    expect(exported.message_queue).toEqual(added)
    await finish()
    expect((await session(sid)).message_queue).toMatchObject({ entries: [], refused: null })
  })

  it('leaves a removed message out when its add is repeated, and still takes one whose add was not saved', async () => {
    const { sid } = await busyChat()
    const [removed, unsaved] = [randomUUID(), randomUUID()]
    await add(sid, 'removed', { request_id: removed })
    await call('remove', { session_id: sid, id: removed })
    vi.spyOn(s.deps.sessionStore, 'save').mockRejectedValueOnce(new Error('disk full'))
    expect((await add(sid, 'unsaved', { request_id: unsaved })).status).toBe(500)
    await add(sid, 'unsaved', { request_id: unsaved })
    expect(texts(await queueOf(await add(sid, 'removed', { request_id: removed })))).toEqual(['unsaved'])
    await finish()
    // The turn that took the other message leaves it out too.
    await add(sid, 'removed', { request_id: removed })
    await settle()
    expect(prompts).toEqual(['hold first', 'unsaved'])
  })

  it('refuses to queue or edit in more than one chat may store, and keeps what waits', async () => {
    const { sid } = await busyChat()
    const [waiting] = (await queueOf(await add(sid, 'waiting'))).entries
    const huge = 'x'.repeat(1_048_576)
    expect((await add(sid, huge)).status).toBe(413)
    expect((await call('edit', { session_id: sid, id: waiting!.id, text: huge })).status).toBe(413)
    expect(texts((await session(sid)).message_queue)).toEqual(['waiting'])
    await finish()
  })

  it.each([
    ['the server owner queued', true, undefined, true],
    ['someone else queued', false, undefined, false],
    ['the server owner queued and someone else edited', true, false, false],
    ['someone else queued and the server owner edited', false, true, false],
  ] as const)('runs a message %s with no more than its writers\' workspace rights', async (_name, sender, editor, rights) => {
    const { sid } = await busyChat()
    const id = randomUUID()
    await s.deps.messageQueues.add({ session_id: sid, request_id: id, text: editor === undefined ? 'hold for its rights' : 'first wording' }, sender)
    if (editor !== undefined) await s.deps.messageQueues.edit({ session_id: sid, id, text: 'hold for its rights' }, editor)
    release()
    await vi.waitFor(() => { expect(prompts).toEqual(['hold first', 'hold for its rights']) })
    expect([...s.deps.registry.activeRuns.values()].filter((run) => run.session_id === sid)).toMatchObject([{ workspaceServerOwner: rights }])
    await finish()
  })
})

it('hands a message for a chat the Agent owns to that owner\'s queue, once', async () => {
  const { s, db, sidecar } = await bootOwnerAttachment()
  try {
    sidecar.respond('gateway.session', (params) => ({ ...attached(snapshot()), receipt: params.action === 'submit' ? admission('queued') : null }))
    const request_id = randomUUID()
    const added = await post(s, '/api/chat/queue/add', { session_id: ownerSid, request_id, text: 'for the owner' })
    expect(added.status).toBe(200)
    expect(MessageQueueResponseSchema.parse(await added.json()).queue.entries).toEqual([])
    expect(sidecar.calls.filter((c) => c.method === 'gateway.session').map((c) => c.params as Row).filter((p) => p.action === 'submit')).toMatchObject([{ request_id }])
    expect(sidecar.calls.some((c) => c.method === 'chat.start')).toBe(false)
  } finally { db.close(); await s.close() }
})

it('projects a stored queue as the shared fixture clients decode', () => {
  const fixtures = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/message-queue.json', import.meta.url), 'utf8')) as Record<string, MessageQueueResponse>
  for (const [state, shared] of Object.entries(fixtures)) {
    const { queue } = shared
    const kept = { connect_card: true, skill_secret: true, server_owner: true, person: null, notification_owner: 'private' }
    const entries = queue.entries.map((entry) => ({ ...entry, ...kept, attachments: entry.attachments.map((file) => ({ ...file, rollback_token: 'private' })) }))
    expect(messageQueueView({ extra: { message_queue: { ...queue, entries } } }), state).toEqual(queue)
    expect(MessageQueueResponseSchema.parse(shared), state).toEqual(shared)
  }
})
