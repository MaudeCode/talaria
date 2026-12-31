/** TAL-3597: a settled, stopped, repeated or compacted turn keeps every row of its own, however much the rows look alike. */
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { SidecarParams } from '@maudecode/talaria-web-contracts'
import { SidecarError } from '../sidecar/client.js'
import type { JournalEvent } from './journal.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { bootTestServer, chatResult, json, openStateDb, post, type TestServer } from '../test/harness.js'
import { runTurn } from '../test/turns.js'
import { str } from '../util.js'

type Row = Record<string, unknown>
type Reply = Partial<ReturnType<typeof chatResult>>

describe('settling a turn by row id', () => {
  const sidecar = new FakeSidecar()
  let s: TestServer
  beforeAll(async () => {
    s = await bootTestServer({ sidecar })
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
  })
  afterEach(() => { vi.restoreAllMocks() })
  afterAll(() => s.close())

  const saveMode = (mode: 'deferred' | 'eager') => vi.spyOn((s.deps.turns as unknown as { deps: { saveMode: () => string } }).deps, 'saveMode').mockReturnValue(mode)
  const chat = async (messages: Row[] = []): Promise<string> => {
    const session = await s.deps.sessionStore.newSession()
    session.messages = messages.map((m) => ({ ...m }))
    session.context_messages = messages.map((m) => ({ ...m }))
    await s.deps.sessionStore.save(session)
    return session.session_id
  }
  /** Each turn's rows as the Agent returns them: the history it was sent, the prompt, then `rows`. */
  const answers = (rows: Row[], reply: (params: SidecarParams<'chat.start'>, messages: Row[]) => Reply = () => ({})) => {
    sidecar.respond('chat.start', (params) => {
      const messages = [...params.conversation_history, { role: 'user', content: params.user_message }, ...rows]
      return chatResult(messages, reply(params, messages))
    })
  }
  type Emit = Parameters<NonNullable<ReturnType<typeof sidecar.responderFor<'chat.start'>>>>[1]
  const work = (emit: Emit, tid: string, output = 'pending') => {
    emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', preview: 'log', args: { path: 'log' }, tid } })
    emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', preview: output, raw_result: output, args: { path: 'log' }, tid, is_error: false } })
  }
  const call = (tid: string): Row => ({ role: 'assistant', content: '', tool_calls: [{ id: tid, type: 'function', function: { name: 'read_file', arguments: '{"path":"log"}' } }] })
  const result = (tid: string, content = 'pending'): Row => ({ role: 'tool', tool_call_id: tid, content })
  const shown = (rows: Row[]) => rows.map((m) => `${str(m.role)}:${str(m.content)}`)
  /** The chat as storage holds it, dropped from memory first; no two rows may share an id. */
  const saved = async (sid: string): Promise<{ messages: Row[]; context: string[] }> => {
    s.deps.sessionStore.sessions.delete(sid)
    const { messages, context_messages } = await s.deps.sessionStore.get(sid)
    expect(new Set(messages.map((m) => m.message_id)).size).toBe(messages.length)
    return { messages, context: shown(context_messages) }
  }
  /** What a client shows, as `role:content` with each call's result, and which rows it shows on their own. */
  const displayed = async (sid: string) => {
    const { messages } = (await json(await s.get(`/api/session?session_id=${sid}`))).session as { messages: Row[] }
    const calls = (m: Row) => ((m.tool_calls ?? []) as Row[]).map((tc) => ` [${str(tc.id)}=${str(tc.result)}]`).join('')
    const shownRows = messages.filter((m) => m.role !== 'tool')
    return { all: shownRows.map((m) => `${str(m.role)}:${str(m.content)}${calls(m)}`), own: shownRows.filter((m) => m._display === 'row').map((m) => str(m.role)) }
  }

  it.each(['deferred', 'eager'] as const)('keeps an identical exchange sent twice (%s save)', async (mode) => {
    saveMode(mode)
    const sid = await chat()
    answers([{ role: 'assistant', content: 'Sure.' }])
    for (let turn = 0; turn < 2; turn += 1) await runTurn(s, sid, 'ok')
    const { messages, context } = await saved(sid)
    const rows = ['user:ok', 'assistant:Sure.', 'user:ok', 'assistant:Sure.']
    expect(shown(messages)).toEqual(rows)
    expect(context).toEqual(rows)
  })

  it('keeps two replies that differ only after their first 500 characters', async () => {
    const [first, second] = ['a', 'b'].map((end) => `${'x'.repeat(599)}${end}`)
    const sid = await chat()
    answers([{ role: 'assistant', content: first }, { role: 'assistant', content: second }])
    await runTurn(s, sid, 'go')
    const { messages, context } = await saved(sid)
    expect(shown(messages)).toEqual(['user:go', `assistant:${first!}`, `assistant:${second!}`])
    expect(context).toEqual(shown(messages))
  })

  it('gives an eager prompt equal to the trailing user row a row of its own', async () => {
    saveMode('eager')
    const sid = await chat([{ role: 'user', content: 'go' }])
    answers([{ role: 'assistant', content: 'Done.' }])
    const { streamId } = await runTurn(s, sid, 'go')
    const { messages, context } = await saved(sid)
    expect(shown(messages)).toEqual(['user:go', 'user:go', 'assistant:Done.'])
    expect(messages.map((m) => m._turn_id)).toEqual([undefined, streamId, streamId])
    expect(context).toEqual(shown(messages))
  })

  it('gives each eager attachment-only prompt its own row and files', async () => {
    saveMode('eager')
    const file = (name: string) => ({ name, path: `${s.workspace}/${name}`, mime: 'text/plain', size: 1, is_image: false })
    const sid = await chat([{ role: 'user', content: '', attachments: [file('one.txt')] }])
    answers([{ role: 'assistant', content: 'Read it.' }])
    await runTurn(s, sid, '', { body: { attachments: [file('two.txt')] } })
    const { messages, context } = await saved(sid)
    expect(messages.map((m) => [m.role, (m.attachments as Row[] | undefined)?.map((a) => a.name)])).toEqual([['user', ['one.txt']], ['user', ['two.txt']], ['assistant', undefined]])
    expect(context).toEqual(['user:', expect.stringMatching(/^user:.*two\.txt/s), 'assistant:Read it.'])
  })

  /** Stops a turn that streamed `before` and then the text `partial`. */
  const stopTurn = async (sid: string, message: string, partial: string, before: (emit: Emit) => void = () => undefined): Promise<void> => {
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      opts.signal?.addEventListener('abort', () => { resolve(chatResult([...params.conversation_history, { role: 'user', content: params.user_message }], { status: 'cancelled' })) })
      before(emit)
      emit({ event: 'token', data: { text: partial } })
    }))
    const { stream_id: streamId } = await json(await post(s, '/api/chat/start', { session_id: sid, message }))
    await s.sse(`/api/chat/stream?stream_id=${str(streamId)}&replay=1`, (f) => f.event === 'token' && partial.startsWith(str((f.data as Row).text)))
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${str(streamId)}`))).cancelled).toBe(true)
    await s.deps.turns.finished(str(streamId))
  }

  it('keeps the partial of each of two turns stopped at the same text, through a later completed turn', async () => {
    const sid = await chat()
    await stopTurn(sid, 'explain', 'The cause is')
    await stopTurn(sid, 'explain', 'The cause is')
    const stopped = await saved(sid)
    const partials = stopped.messages.filter((m) => m._partial)
    expect(shown(partials)).toEqual(['assistant:The cause is', 'assistant:The cause is'])
    expect(new Set(partials.map((m) => m._turn_id)).size).toBe(2)
    expect(stopped.context).toEqual(['user:explain', 'assistant:The cause is', 'user:explain', 'assistant:The cause is'])
    answers([{ role: 'assistant', content: 'Finished.' }])
    await runTurn(s, sid, 'continue')
    const { messages, context } = await saved(sid)
    expect(messages.slice(0, stopped.messages.length)).toEqual(stopped.messages)
    expect(shown(messages.slice(stopped.messages.length))).toEqual(['user:continue', 'assistant:Finished.'])
    expect(context).toEqual([...stopped.context, 'user:continue', 'assistant:Finished.'])
  })

  // TAL-3599: one joined block used to hide which text came before the call and which after it.
  it.each([
    ['stopped', 'cancelled'], ['failed by the Agent', 'error'], ['failed by a lost sidecar', 'error'],
  ])('saves the text, the call with its result and the later text of a turn %s in the order they streamed', async (end, outcome) => {
    const sid = await chat()
    // The open bracket could still become an audio tag, so the live stream holds it back.
    const last = 'The cause is [the log'
    const before = (emit: Emit) => {
      emit({ event: 'token', data: { text: 'Checking the log.' } })
      work(emit, 'c1')
    }
    if (end === 'stopped') await stopTurn(sid, 'explain', last, before)
    else {
      sidecar.respond('chat.start', (params, emit) => {
        before(emit)
        emit({ event: 'token', data: { text: last } })
        if (end === 'failed by a lost sidecar') throw new SidecarError('boom', { condition: 'sidecar_error' })
        return chatResult([...params.conversation_history, { role: 'user', content: params.user_message }], { status: 'error', failed: true, error: 'boom' })
      })
      const { stream_id: streamId } = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'explain' }))
      await s.deps.turns.finished(str(streamId))
    }
    const { messages } = await saved(sid)
    expect(messages.slice(1).map((m) => [((m._partial_tool_calls ?? []) as Row[]).map((tc) => [tc.tid, tc.snippet]), m._partial, m._terminal_state])).toEqual([
      [[['c1', 'pending']], true, undefined], [[], true, undefined], [[], undefined, outcome],
    ])
    const { all } = await displayed(sid)
    expect(all.slice(1, 3)).toEqual(['assistant:Checking the log. [c1=pending]', `assistant:${last}`])
  })

  it.each([
    ['a middle row', (rows: JournalEvent[]) => rows.filter((e) => (e.payload as Row).text !== 'Middle. ')],
    ['its last rows', (rows: JournalEvent[]) => rows.slice(0, rows.findIndex((e) => e.event === 'reasoning'))],
  ])('keeps all a stopped turn streamed when its journal lost %s (TAL-3599)', async (_lost, damage) => {
    const { journal } = s.deps
    const read = journal.readRunEvents.bind(journal)
    vi.spyOn(journal, 'readRunEvents').mockImplementation(async (...args) => damage(await read(...args)))
    const sid = await chat()
    await stopTurn(sid, 'explain', 'Last.', (emit) => {
      for (const text of ['First. ', 'Middle. ']) emit({ event: 'token', data: { text } })
      emit({ event: 'reasoning', data: { text: 'Why.' } })
    })
    expect((await saved(sid)).messages.filter((m) => m._partial).map((m) => [m.content, m.reasoning])).toEqual([['First. Middle. Last.', 'Why.']])
  })

  it('attaches a turn\'s files to the prompt that sent them, not to an earlier prompt or a steer with the same text (TAL-3599)', async () => {
    const text = 'Compare the attached report with the numbers from last week'
    const sid = await chat([{ role: 'user', content: text }, { role: 'assistant', content: 'Which report?' }])
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    sidecar.respond('chat.start', async (params, emit) => {
      work(emit, 'c1')
      await post(s, '/api/chat/steer', { session_id: sid, text, steer_id: 'steer-files' })
      emit({ event: 'steer_pending', data: { text: '' } })
      return chatResult([...params.conversation_history, { role: 'user', content: params.user_message }, call('c1'), result('c1'), { role: 'user', content: text, display_kind: 'steer' }, { role: 'assistant', content: 'They match.' }], { current_turn_index: params.conversation_history.length })
    })
    await runTurn(s, sid, text, { body: { attachments: [{ name: 'report.txt', path: `${s.workspace}/report.txt`, mime: 'text/plain', size: 1, is_image: false }] } })
    const { messages } = await saved(sid)
    expect(messages.filter((m) => m.role === 'user').map((m) => [m.content, Boolean(m._steer), (m.attachments as Row[] | undefined)?.map((a) => a.name)])).toEqual([[text, false, undefined], [text, false, ['report.txt']], [text, true, undefined]])
  })

  describe('compacted mid-turn (TAL-3598)', () => {
    const history: Row[] = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Hello.' }]
    const marker: Row = { role: 'user', content: '[CONTEXT COMPACTION] earlier work' }
    const answer: Row = { role: 'assistant', content: 'Fixed.' }
    const compact = (emit: Emit) => {
      emit({ event: 'compressing', data: { session_id: 'x', message: 'Compressing context' } })
      emit({ event: 'compression_finished', data: { session_id: 'x' } })
    }
    /** A turn that streams `stream` and hands back `rows`, the Agent's compacted list. */
    const compacted = (rows: Row[], turn: Reply, stream: (emit: Emit) => void | Promise<void>) => {
      sidecar.respond('chat.start', async (_params, emit) => { await stream(emit); return chatResult(rows, { compressed: true, context_messages: structuredClone(rows), ...turn }) })
    }
    const opening = ['user:hi', 'assistant:Hello.', 'user:fix it']
    const twoCalls = (emit: Emit) => {
      emit({ event: 'token', data: { text: 'Checking.' } })
      work(emit, 'c1')
      emit({ event: 'interim_assistant', data: { text: 'Checking.' } })
      work(emit, 'c2')
      compact(emit)
      emit({ event: 'token', data: { text: 'Fixed.' } })
    }

    // Two identical checks: only their call ids tell them apart.
    it.each<[string, Row[], Reply]>([
      ['summarized the whole turn but its prompt', [marker, { role: 'user', content: 'fix it' }, answer], { current_turn_index: 1 }],
      ['kept the last call with its output cut', [marker, { role: 'user', content: 'fix it' }, call('c2'), result('c2', '[output cut]'), answer], { current_turn_index: 1 }],
      ['no longer holds the prompt', [...history, marker, call('c2'), result('c2'), answer], { current_turn_output_index: 3 }],
      ['holds only its own follow-up request and the answer', [...history, marker, { role: 'user', content: 'Go on.' }, answer], { current_turn_output_index: 3 }],
    ])('keeps the prompt and both calls when the Agent %s', async (_name, rows, turn) => {
      const sid = await chat(history)
      compacted(rows, turn, twoCalls)
      const { streamId } = await runTurn(s, sid, 'fix it')
      const { messages, context } = await saved(sid)
      expect(messages.filter((m) => m.message_id === `prompt:${streamId}`)).toHaveLength(1)
      expect(context).toEqual(shown(rows))
      // The work before the compaction belongs to the reply's activity, never to a second reply.
      const followUp = rows.some((m) => m.content === 'Go on.')
      expect(await displayed(sid)).toEqual({
        all: [...opening, 'assistant:Checking. [c1=pending]', 'assistant:Checking. [c2=pending]', 'marker:[CONTEXT COMPACTION] earlier work', ...(followUp ? ['user:Go on.'] : []), 'assistant:Fixed.'],
        own: ['user', 'assistant', 'user', 'marker', ...(followUp ? ['user'] : []), 'assistant'],
      })
    })

    it.each<Reply>([{ failed: true, error: 'provider down' }, { status: 'cancelled' }])('keeps the summary and the work after it for the model when its prompt is on the summary and the turn ends with %o (TAL-3610)', async (end) => {
      const sid = await chat(history)
      const rows = [{ ...marker, content: `${str(marker.content)}\n\nfix it` }, call('c2'), result('c2')]
      compacted(rows, { current_turn_index: 0, ...end }, (emit) => { work(emit, 'c1'); compact(emit); work(emit, 'c2') })
      await runTurn(s, sid, 'fix it')
      expect((await saved(sid)).context).toEqual([...shown(rows), 'assistant:Operation interrupted.'])
      // The summary holds the earlier turns too, so an undo of this one never cuts the model's history at it.
      expect((await post(s, '/api/session/undo', { session_id: sid })).status).toBe(200)
      expect(shown(await s.deps.sessions.readModelContext(await s.deps.sessionStore.get(sid)))).toEqual(shown(history))
    })

    it('shows each call and the compaction once through the next turn when the Agent stored them', async () => {
      const db = openStateDb(join(s.state, 'state.db'))
      onTestFinished(() => { db.close() })
      db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, message_uid TEXT, tool_calls TEXT, tool_call_id TEXT, _compressed_summary INTEGER, active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0)`)
      const sid = await chat()
      db.prepare("INSERT INTO sessions VALUES (?, 'webui', 1)").run(sid)
      /** `rows` as the Agent returns them, each with the uid it is stored under. */
      const stored = (turn: string, rows: Row[]): Row[] => rows.map((row, i) => {
        const m = { ...row, message_uid: `${turn}-${String(i)}` }
        db.prepare('INSERT INTO messages (session_id, role, content, timestamp, message_uid, tool_calls, tool_call_id, _compressed_summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(sid, str(row.role), str(row.content), Date.now() / 1000, m.message_uid, row.tool_calls ? JSON.stringify(row.tool_calls) : null, str(row.tool_call_id) || null, row === marker ? 1 : null)
        return m
      })
      sidecar.respond('chat.start', (_params, emit) => {
        work(emit, 'c1')
        work(emit, 'c2')
        compact(emit)
        work(emit, 'c3')
        // A second attempt the Agent gave up on: it announces no end.
        emit({ event: 'compressing', data: { session_id: 'x', message: 'Compressing context' } })
        const rows = stored('one', [marker, { role: 'user', content: 'fix it' }, call('c2'), result('c2'), call('c3'), result('c3'), answer])
        return chatResult(rows, { compressed: true, current_turn_index: 1, context_messages: structuredClone(rows) })
      })
      await runTurn(s, sid, 'fix it')
      sidecar.respond('chat.start', (params) => chatResult([...params.conversation_history, ...stored('two', [{ role: 'user', content: params.user_message }, { role: 'assistant', content: 'Welcome.' }])], { current_turn_index: params.conversation_history.length }))
      await runTurn(s, sid, 'thanks')
      await saved(sid)
      expect((await displayed(sid)).all).toEqual(['user:fix it', 'assistant: [c1=pending] [c2=pending]', 'marker:[CONTEXT COMPACTION] earlier work', 'assistant: [c3=pending]', 'assistant:Fixed.', 'user:thanks', 'assistant:Welcome.'])
    })

    it('keeps a steer between the summarized calls it came between', async () => {
      const sid = await chat(history)
      sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
      compacted([marker, { role: 'user', content: 'fix it' }, answer], { current_turn_index: 1 }, async (emit) => {
        work(emit, 'c1')
        await post(s, '/api/chat/steer', { session_id: sid, text: 'check again', steer_id: 'steer-1' })
        emit({ event: 'steer_pending', data: { text: '' } })
        work(emit, 'c2')
        compact(emit)
      })
      await runTurn(s, sid, 'fix it')
      await saved(sid)
      expect((await displayed(sid)).all).toEqual([...opening, 'assistant: [c1=pending]', 'user:check again', 'assistant: [c2=pending]', 'marker:[CONTEXT COMPACTION] earlier work', 'assistant:Fixed.'])
    })

    // TAL-3616: the Agent hands an id out again once a compaction dropped the call that had it.
    it('keeps both calls that share an id, and the steers between them', async () => {
      const sid = await chat(history)
      sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
      const steer = async (emit: Emit, text: string) => {
        await post(s, '/api/chat/steer', { session_id: sid, text, steer_id: text })
        emit({ event: 'steer_pending', data: { text: '' } })
      }
      // The compaction summarized the first steer's own row and kept the second's.
      const rows = [marker, { role: 'user', content: 'fix it' }, call('c1'), result('c1', 'second'), { role: 'user', display_kind: 'steer', content: '[OUT-OF-BAND USER MESSAGE]\nafter\n[/OUT-OF-BAND USER MESSAGE]' }, answer]
      compacted(rows, { current_turn_index: 1 }, async (emit) => {
        work(emit, 'c1', 'first')
        await steer(emit, 'before')
        compact(emit)
        work(emit, 'c1', 'second')
        await steer(emit, 'after')
      })
      const { frames } = await runTurn(s, sid, 'fix it')
      const { messages, context } = await saved(sid)
      expect(context).toEqual(shown(rows))
      expect(messages.flatMap((m) => ((m.tool_calls ?? []) as Row[]).map((tc) => tc.id))).toEqual(['c1'])
      expect((await displayed(sid)).all.map((row) => row.replace(/\[[^=\]]+=/, '['))).toEqual([...opening, 'assistant: [first]', 'user:before', 'marker:[CONTEXT COMPACTION] earlier work', 'assistant: [second]', 'user:after', 'assistant:Fixed.'])
      // The reply's activity lists both, each with its own result.
      const { messages: rowsShown } = (await json(await s.get(`/api/session?session_id=${sid}`))).session as { messages: Row[] }
      const scene = rowsShown.at(-1)!._anchor_activity_scene as { activity_rows: { role: string; tool: Row }[] }
      expect(scene.activity_rows.filter((row) => row.role === 'tool').map((row) => row.tool.result)).toEqual(['first', 'second'])
      // So does the live stream: a client keys its cards by these ids.
      const live = (event: string) => frames.filter((f) => f.event === event).map((f) => str((f.data as Row).id))
      expect(new Set(live('tool')).size).toBe(2)
      expect(live('tool_complete')).toEqual(live('tool'))
    })

    it('settles from the Agent\'s rows when the journal lost a call (TAL-3616)', async () => {
      const { journal } = s.deps
      const open = journal.writer.bind(journal)
      vi.spyOn(journal, 'writer').mockImplementation(async (...args) => {
        const writer = await open(...args)
        const append = writer.appendSseEvent.bind(writer)
        vi.spyOn(writer, 'appendSseEvent').mockImplementation((event, data, meta) => (event === 'tool' && (data as Row).id === 'c1' ? Promise.reject(new Error('disk full')) : append(event, data, meta)))
        return writer
      })
      const sid = await chat(history)
      compacted([marker, { role: 'user', content: 'fix it' }, call('c1'), result('c1'), call('c2'), result('c2'), answer], { current_turn_index: 1 }, twoCalls)
      await runTurn(s, sid, 'fix it')
      await saved(sid)
      expect((await displayed(sid)).all).toEqual([...opening.slice(0, 2), 'marker:[CONTEXT COMPACTION] earlier work', 'user:fix it', 'assistant: [c1=pending]', 'assistant: [c2=pending]', 'assistant:Fixed.'])
    })
  })
})
