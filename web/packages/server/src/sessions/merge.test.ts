import { describe, expect, it, vi } from 'vitest'
import type { JournalEvent } from './journal.js'
import { BODY_EXCERPT_LIMIT, truncateToolArgs, assistantReplyAdded, extractToolCallsFromMessages, markerKind, mergeDisplayMessagesAfterAgentResult, mergeSessionMessagesAppendOnly, messageIdentity, normalizeAssistantDisplay, sanitizeMessagesForApi, sessionLacksFinalAssistantAnswer, splitDisplayText, toolOutcome, turnRowsStart, withBodyExcerpts, withDisplayMedia, withMarkerKinds, withToolCallOutcomes, withFinalAssistantAnswer, withPendingUserTurn, withoutRunningTurnOutput, withRunningTurnPlaced } from './merge.js'
import cronPrompts from '../test/fixtures/cron-prompts.json' with { type: 'json' }
import agentSupport from '../../../../sidecar/agent_support.json' with { type: 'json' }

describe('withFinalAssistantAnswer (TAL-1030)', () => {
  const opts = { turnStart: 0, previousContext: [], prompt: { role: 'user', content: 'question', api_content: 'Expanded prompt' }, streamedText: 'Streamed prose', toolLimitReached: false }
  it('retains the admitted prompt and model projection when the result contains no rows', () => {
    expect(withFinalAssistantAnswer([], 'Final prose', opts).rows).toEqual([opts.prompt, { role: 'assistant', content: 'Final prose' }])
  })
  it('preserves structured authoritative answers and their model-facing fields', () => {
    const rows = [{ role: 'user', content: 'question' }, { role: 'assistant', content: [{ type: 'text', text: 'Rewritten' }], api_content: 'Model text' }]
    expect(withFinalAssistantAnswer(rows, 'Old text', opts).rows).toBe(rows)
  })
  it('keeps inline reasoning in model context for the existing display projection', () => {
    const rows = [{ role: 'user', content: 'question' }]
    const { rows: result } = withFinalAssistantAnswer(rows, '<think>reasoning</think>Final prose', opts)
    expect(result.at(-1)).toMatchObject({ content: '<think>reasoning</think>Final prose' })
    expect(normalizeAssistantDisplay(result.at(-1))).toMatchObject({ content: 'Final prose', reasoning: 'reasoning' })
    expect(rows).toHaveLength(1)
  })
  it('recovers after a tool-call assistant row, preserving every activity segment', () => {
    const rows = [{ role: 'user', content: 'question' }, { role: 'assistant', content: 'Working', tool_calls: [{ id: 'tool' }] }]
    const { rows: result } = withFinalAssistantAnswer(rows, 'Final prose', opts)
    expect(result.slice(0, -1)).toEqual(rows)
    expect(result.at(-1)).toEqual({ role: 'assistant', content: 'Final prose' })
  })
  it.each(['[SILENT]', 'NO_REPLY'])('keeps %s intact for the existing background silence policy', (marker) => {
    expect(withFinalAssistantAnswer([{ role: 'user', content: 'question' }], marker, opts).rows.at(-1)).toEqual({ role: 'assistant', content: marker })
  })
})

describe('turnRowsStart (TAL-3597)', () => {
  const [old, prompt, answer] = [{ role: 'user', content: 'go' }, { role: 'user', content: 'go' }, { role: 'assistant', content: 'Done.' }]
  const marker = { role: 'user', content: '[CONTEXT COMPACTION] summary' }
  it.each<[string, Record<string, unknown>[], Parameters<typeof turnRowsStart>[1], number]>([
    ['the index the Agent proved, whatever was sent', [marker, prompt, answer], { index: 1, sent: 9, compressed: true }, 1],
    ['the end of the history that was sent', [old, answer, prompt, answer], { sent: 2, compressed: false }, 2],
    ['the end of a transcript that adds nothing to the history', [old, answer], { sent: 2, compressed: false }, 2],
    ['the start of a compacted transcript of the turn\'s output alone', [marker, answer], { sent: 9, compressed: true }, 0],
    ['no row of a compacted transcript that could hold earlier ones', [marker, old, answer], { sent: 9, compressed: true }, 3],
    ['the start of a reply without the history', [answer], { sent: 9, compressed: false }, 0],
  ])('is %s', (_name, rows, turn, start) => { expect(turnRowsStart(rows, turn)).toBe(start) })
})

describe('a compacted turn\'s rows (TAL-3598)', () => {
  const event = (name: string, payload: Record<string, unknown> = {}): JournalEvent => ({ version: 1, event_id: 't:0', seq: 0, run_id: 't', session_id: 's', event: name, type: name, created_at: 1, terminal: false, terminal_state: null, payload })
  const work = (id: string) => [event('tool', { id, name: 'read_file', args: {} }), event('tool_complete', { id, name: 'read_file', preview: 'ok' })]
  const [prompt, answer] = [{ role: 'user', content: 'go' }, { role: 'assistant', content: 'Done.' }]
  const call = (id: string) => [{ role: 'assistant', content: '', tool_calls: [{ id, function: { name: 'read_file', arguments: '{}' } }] }, { role: 'tool', tool_call_id: id, content: 'ok' }]
  const events = [...work('c1'), ...work('c2'), ...work('c3')]
  // `calls`: how many calls had started when the last compaction finished. The rows before it are the partial ones.
  it.each<[string, JournalEvent[], number, Record<string, unknown>[], string[]]>([
    ['the last compaction that finished', events, 1, [...call('c2'), ...call('c3'), answer], ['user', 'before:c1', 'assistant', 'tool', 'assistant', 'tool', 'assistant']],
    ['a compaction that announced nothing', events, 0, [...call('c3'), answer], ['user', 'before:c1,c2', 'assistant', 'tool', 'assistant']],
    ['a compaction that cut off a reply the Agent then discarded', [...work('c1'), event('token', { text: 'Half a' })], 1, [answer], ['user', 'before:c1', 'assistant']],
    ['a compaction before the turn did anything', work('c3'), 0, [...call('c3'), answer], ['user', 'assistant', 'tool', 'assistant']],
  ])('split at %s', (_name, journal, calls, rows, shown) => {
    const merged = mergeDisplayMessagesAfterAgentResult([], [prompt, ...rows], 'go', { turnId: 't', compacted: { events: journal, calls } })
    expect(merged.map((m) => (m._before_compaction ? `before:${(m._partial_tool_calls as { tid: string }[]).map((tc) => tc.tid).join(',')}${String(m.content)}` : m.role))).toEqual(shown)
  })
})

describe('settlement tool outcomes (TAL-1718)', () => {
  // 399 settled turns of one `terminal` call each (every eighth exits non-zero), then the settling turn's two calls.
  const result = (n: number, j = 0) => JSON.stringify({ output: `out ${String(n)}.${String(j)}`, exit_code: n % 8 === 0 ? 1 : 0 })
  const turn = (n: number, results: string[]): Record<string, unknown>[] => [
    { role: 'user', content: `Q${String(n)}`, _turn_id: `run-${String(n)}` },
    { role: 'assistant', content: '', tool_calls: results.map((_, j) => ({ id: `c${String(n)}-${String(j)}`, function: { name: 'terminal', arguments: '{}' } })), _turn_id: `run-${String(n)}` },
    ...results.map((content, j) => ({ role: 'tool', tool_call_id: `c${String(n)}-${String(j)}`, content, _turn_id: `run-${String(n)}` })),
    { role: 'assistant', content: `A${String(n)}`, _turn_id: `run-${String(n)}` },
  ]
  const earlier = Array.from({ length: 399 }, (_, n) => turn(n, [result(n)])).flat()
  const messages = [...earlier, ...turn(399, [result(399, 0), result(399, 1)])]
  const resultParses = (run: () => unknown): unknown[] => {
    const texts = new Set(messages.flatMap((m) => (m.role === 'tool' ? [m.content] : [])))
    const parse = vi.spyOn(JSON, 'parse')
    try {
      run()
      return parse.mock.calls.flatMap(([text]) => (texts.has(text) ? [text] : []))
    } finally { parse.mockRestore() }
  }

  it('classifies only the settling turn\'s results and records what classifying every row records', () => {
    const recorded = extractToolCallsFromMessages(earlier)
    const expected = extractToolCallsFromMessages(messages, [], recorded)
    expect(expected.filter((tc) => tc.is_error)).toHaveLength(50)
    let calls: unknown
    expect(resultParses(() => { calls = extractToolCallsFromMessages(messages, [], recorded, earlier.length) })).toEqual([result(399, 0), result(399, 1)])
    expect(calls).toEqual(expected)
  })

  it('classifies an earlier row again when its record no longer matches its result', () => {
    const recorded = extractToolCallsFromMessages(earlier)
    const changed = messages.map((m) => (m.tool_call_id === 'c1-0' ? { ...m, content: '{"error": "boom"}' } : m))
    expect(extractToolCallsFromMessages(changed, [], recorded, earlier.length).find((tc) => tc.tid === 'c1-0')).toMatchObject({ is_error: true, snippet: '{"error": "boom"}' })
  })
})

describe('toolOutcome (TAL-313)', () => {
  it('renders a JSON-object result as key/value rows in its key order, capped like its text (TAL-2318)', () => {
    const fields = toolOutcome(JSON.stringify({ sessions: [{ id: 'a', title: 'T' }], total: 2, note: 'x\\ny', empty: [] })).result_view.fields
    expect(fields).toEqual([
      { key: 'sessions', value: '- id: a\n  title: T', multiline: true },
      { key: 'total', value: '2', multiline: false },
      { key: 'note', value: 'x\ny', multiline: true },
      { key: 'empty', value: '[]', multiline: false },
    ])
    // A large object keeps its rows within the snippet budget and offers the whole result.
    const big = toolOutcome(JSON.stringify(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, 'v'.repeat(20)]))))
    expect(big.capped).toBe(true)
    expect(big.result_view.fields!.length).toBeLessThan(500)
  })
  it('projects a locator only from a successful draft producer tool reply, across persisted calls', () => {
    const content = JSON.stringify({ draft_id: 'd_1234abcd', version: 1, card: '::draft-card{id="d_1234abcd" v="1"}' })
    expect(toolOutcome(content, 'draft_card').result_view.outbound_draft).toEqual({ draft_id: 'd_1234abcd', card: 1 })
    expect(toolOutcome(content, 'terminal').result_view.outbound_draft).toBeUndefined()
    expect(toolOutcome(content, 'draft_card', true).result_view.outbound_draft).toBeUndefined()
    expect(toolOutcome('::draft-card{id="d_1234abcd" v="1"}', 'draft_card').result_view.outbound_draft).toBeUndefined()
    const messages = withToolCallOutcomes([
      { role: 'assistant', tool_calls: [{ id: 'draft', function: { name: 'draft_card', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'draft', content },
    ], [], null)
    expect(messages[0]).toMatchObject({ tool_calls: [{ result_view: { outbound_draft: { draft_id: 'd_1234abcd', card: 1 } } }] })
  })
  it('fails a result that reports an error, a non-zero exit code, or success false, in any persisted shape', () => {
    const failed: unknown[] = [
      { exit_code: 2, output: 'x' }, '{"exitCode": 1}', '{"error": "boom"}', { error: { code: 'E' } }, { error: true }, '{"success": false}',
      [{ type: 'text', text: '{"exit_code": 127}' }],
    ]
    for (const raw of failed) expect(toolOutcome(raw).is_error, JSON.stringify(raw)).toBe(true)
    const succeeded: unknown[] = [
      { exit_code: 0, output: 'ok' }, '{"exit_code": 0, "error": ""}', '{"error": null, "success": true}', { exit_code: '2' }, 'exit_code: 2 error: boom',
      '["error"]', '', undefined, null, { error: {} }, { error: [] }, { error: false },
    ]
    for (const raw of succeeded) expect(toolOutcome(raw).is_error, JSON.stringify(raw)).toBe(false)
  })

  it('renders a skill_manage refusal neutrally unless its rollback failed, as Agent v0.22.3 does (TAL-1261)', () => {
    // The Agent's own retry loop; the marker counts only in the error text.
    const refusal = { success: false, error: 'Skill body exceeds the 20000 character limit.', file_preview: 'ROLLBACK FAILED is only data here' }
    expect(toolOutcome(refusal, 'skill_manage').is_error).toBe(false)
    expect(toolOutcome(JSON.stringify(refusal), 'skill_manage').is_error).toBe(false)
    expect(toolOutcome({ success: false, error: 'ROLLBACK FAILED: 2 files left changed' }, 'skill_manage').is_error).toBe(true)
    expect(toolOutcome(refusal, 'terminal').is_error).toBe(true)
    expect(toolOutcome(refusal).is_error).toBe(true)
    // Neutral beats the provider's flag, as the Agent's own renderer does.
    expect(toolOutcome(refusal, 'skill_manage', true).is_error).toBe(false)
    expect(toolOutcome('', 'terminal', true).is_error).toBe(true)
  })

  it('fails a failed status and a batch where every item errored, as Agent v0.22.3 does (TAL-1261)', () => {
    const failed: unknown[] = [
      '{"status": "failed"}', { status: 'error' }, { status: 'FAILED' },
      { results: [{ error: 'interrupted' }, { error: { message: 'interrupted' } }] },
    ]
    for (const raw of failed) expect(toolOutcome(raw, 'delegate_task').is_error, JSON.stringify(raw)).toBe(true)
    const succeeded: unknown[] = [
      { status: 'completed' }, { status: 'degraded' }, { results: [] }, { results: [{ error: 'interrupted' }, { summary: 'done' }] },
      { results: [{ error: 'interrupted' }, 'text'] }, { results: [{ error: '' }] },
    ]
    for (const raw of succeeded) expect(toolOutcome(raw, 'delegate_task').is_error, JSON.stringify(raw)).toBe(false)
  })

  it('judges every persisted and live call by its own tool name (TAL-1261)', () => {
    const refusal = JSON.stringify({ success: false, error: 'Skill body exceeds the 20000 character limit.' })
    const messages = [
      { role: 'assistant', content: '', tool_calls: [{ id: 's1', function: { name: 'skill_manage', arguments: '{}' } }, { id: 'f1', function: { name: 'patch', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 's1', content: refusal },
      { role: 'tool', tool_call_id: 'f1', content: refusal },
    ]
    expect(extractToolCallsFromMessages(messages).map((tc) => [tc.tid, tc.is_error])).toEqual([['s1', false], ['f1', true]])
    const projected = withToolCallOutcomes(messages, [], null)[0] as { tool_calls: Record<string, unknown>[] }
    expect(projected.tool_calls.map((tc) => [tc.id, tc.is_error])).toEqual([['s1', false], ['f1', true]])
    const anthropic = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 's1', name: 'skill_manage', input: {} }, { type: 'tool_use', id: 'f1', name: 'patch', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 's1', content: refusal, is_error: true }, { type: 'tool_result', tool_use_id: 'f1', content: 'ok', is_error: true }] },
    ]
    expect(extractToolCallsFromMessages(anthropic).map((tc) => [tc.tid, tc.is_error])).toEqual([['s1', false], ['f1', true]])
    const flagged = withToolCallOutcomes(anthropic, [], null)[0] as unknown as { tool_calls: Record<string, unknown>[] }
    expect(flagged.tool_calls.map((tc) => [tc.id, tc.is_error])).toEqual([['s1', false], ['f1', true]])
  })

  it('reports the result snippet', () => {
    expect(toolOutcome('plain').result_text).toBe('plain')
    expect(toolOutcome({ output: 'x' }).result_text).toBe('{"output":"x"}')
    expect(toolOutcome([{ type: 'text', text: 'part' }]).result_text).toBe('part')
    expect(toolOutcome('a'.repeat(4001)).result_text).toBe(`${'a'.repeat(4000)}...`)
    expect(toolOutcome(undefined).result_text).toBe('')
  })

  it('reports the result view both clients render (TAL-315)', () => {
    const cases: [unknown, Record<string, unknown>][] = [
      // Terminal results: output, stderr, error, then the exit code only when it is non-zero or nothing else shows.
      ['{"output":"line one\\nline two\\n","exit_code":0,"error":null}', { stdout: 'line one\nline two' }],
      [{ output: 'a\\nb', stderr: 'warn', exit_code: 1, error: 'boom' }, { stdout: 'a\nb', stderr: 'warn', error: 'boom', exit_code: 1 }],
      [{ stdout: 'x', exitCode: '3' }, { stdout: 'x', exit_code: 3 }],
      [{ output: '', exit_code: 0 }, { exit_code: 0 }],
      // TAL-1910: the Agent's approval note is its own section; it alone is enough to show, and only a real note counts.
      [{ output: 'x', exit_code: 1, error: null, approval: 'auto-approved' }, { stdout: 'x', exit_code: 1, approval_note: 'auto-approved' }],
      [{ output: '', exit_code: 0, approval: 'auto-approved' }, { approval_note: 'auto-approved' }],
      [{ output: 'x', approval: true }, { stdout: 'x' }],
      [{ output: 'x', approval: '  ' }, { stdout: 'x' }],
      ['{"output":"done\\n","exit_code":1e300,"error":null}', { stdout: 'done' }],
      [{ exit_code: 'abc', error: 'denied' }, { error: 'denied' }],
      ['{\\"output\\":\\"pwd\\n\\",\\"exit_code\\":0,\\"error\\":null}', { stdout: 'pwd' }],
      // Nested JSON strings unwrap; escaped line breaks become real ones.
      [JSON.stringify(JSON.stringify({ output: 'nested', exit_code: 0 })), { stdout: 'nested' }],
      [{ result: JSON.stringify({ stdout: 'inner', exit_code: 4 }) }, { stdout: 'inner', exit_code: 4 }],
      [{ content: 'tab\\there\\r\\nnext' }, { text: 'tab\there\nnext' }],
      // Other objects: the first readable value; an array of text parts joins; anything else is pretty JSON.
      [{ results: [{ title: 'Hermes WebUI' }], exit_code: 0, error: null }, { text: '[\n  {\n    "title": "Hermes WebUI"\n  }\n]' }],
      [{ result: '', message: 'saved' }, { text: 'saved' }],
      [{ content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] }, { text: 'one\ntwo' }],
      [[{ type: 'text', text: 'part' }], { text: 'part' }],
      [[{ title: 'match' }], { text: '[\n  {\n    "title": "match"\n  }\n]' }],
      // TAL-2318: an object's rows ship beside its text.
      [{ a: 1 }, { text: '{\n  "a": 1\n}', fields: [{ key: 'a', value: '1', multiline: false }] }],
      // Scalars and plain text; text that is not JSON stays as written.
      [42, { text: '42' }], [true, { text: 'true' }], ['true', { text: 'true' }],
      ['plain \\n text', { text: 'plain \\n text' }], ['{"output": "unterminated"', { text: '{"output": "unterminated"' }],
      ['', {}], [undefined, {}], [null, {}], [{}, {}],
    ]
    // The sections alone: a failed call's outcome (TAL-2335) has its own tests.
    for (const [raw, view] of cases) {
      const { outcome: _outcome, ...sections } = toolOutcome(raw).result_view
      expect(sections, JSON.stringify(raw)).toEqual(view)
    }
  })

  it('caps every result view field at the result cap (TAL-315)', () => {
    const long = 'x'.repeat(5000)
    const lengths = (raw: unknown) => Object.entries(toolOutcome(raw).result_view ?? {}).flatMap(([key, value]) => (typeof value === 'string' ? [[key, value.length, value.endsWith('x...')]] : []))
    expect(lengths({ output: long, stderr: long, error: long })).toEqual([['stdout', 4003, true], ['stderr', 4003, true], ['error', 4003, true]])
    expect(lengths(long)).toEqual([['text', 4003, true]])
  })
})

describe('withToolCallOutcomes (TAL-313)', () => {
  it('resolves a call identified only by tool_call_id', () => {
    const [assistant] = withToolCallOutcomes([
      { role: 'assistant', content: '', tool_calls: [{ tool_call_id: 'c1', function: { name: 'terminal', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '{"exit_code": 1}' },
    ], [{ tid: 'c1', assistant_msg_idx: 0, duration: 2 }], null)
    expect((assistant as { tool_calls: unknown[] }).tool_calls).toEqual([expect.objectContaining({ tool_call_id: 'c1', done: true, is_error: true, duration: 2, result: '{"exit_code": 1}' })])
  })

  it('pairs a reused id with the latest earlier call, so each call keeps its own outcome', () => {
    const call = (id: string) => ({ role: 'assistant', content: '', tool_calls: [{ id, function: { name: 'terminal', arguments: '{}' } }] })
    const rows = withToolCallOutcomes([
      { role: 'user', content: 'one' }, call('call_1'), { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
      { role: 'user', content: 'two' }, call('call_1'), { role: 'tool', tool_call_id: 'call_1', content: '{"exit_code": 3}' },
    ], [{ tid: 'call_1', assistant_msg_idx: 1, duration: 1 }, { tid: 'call_1', assistant_msg_idx: 4, duration: 5 }], null) as { tool_calls?: Record<string, unknown>[] }[]
    expect([rows[1], rows[4]].map((m) => { const c = m?.tool_calls?.[0]; return [c?.result, c?.is_error, c?.duration] })).toEqual([['ok', false, 1], ['{"exit_code": 3}', true, 5]])
  })

  it('keeps each turn\'s own duration when a later turn reuses an id', () => {
    const call = (id: string) => ({ role: 'assistant', content: '', tool_calls: [{ id, function: { name: 'terminal', arguments: '{}' } }] })
    const messages = [call('call_1'), { role: 'tool', tool_call_id: 'call_1', content: 'a' }, call('call_1'), { role: 'tool', tool_call_id: 'call_1', content: 'b' }]
    const settled = extractToolCallsFromMessages(messages, [{ name: 'terminal', tid: 'call_1', duration: 9 }], [{ tid: 'call_1', assistant_msg_idx: 0, duration: 1 }])
    expect(settled.map((c) => [c.assistant_msg_idx, c.duration])).toEqual([[0, 1], [2, 9]])
  })

  it('keeps every live duration when one turn repeats an id', () => {
    const call = (id: string) => ({ role: 'assistant', content: '', tool_calls: [{ id, function: { name: 'terminal', arguments: '{}' } }] })
    const messages = [call('call_1'), { role: 'tool', tool_call_id: 'call_1', content: 'a' }, call('call_1'), { role: 'tool', tool_call_id: 'call_1', content: 'b' }]
    const settled = extractToolCallsFromMessages(messages, [{ name: 'terminal', tid: 'call_1', duration: 1 }, { name: 'terminal', tid: 'call_1', duration: 2 }])
    expect(settled.map((c) => [c.assistant_msg_idx, c.duration])).toEqual([[0, 1], [2, 2]])
  })
})

describe('withBodyExcerpts (TAL-456)', () => {
  const excerptOf = (content: unknown, role = 'user'): Record<string, unknown> => withBodyExcerpts([{ role, content }], null, null)[0] as Record<string, unknown>

  it('leaves a body at the limit alone and collapses one character more', () => {
    expect(BODY_EXCERPT_LIMIT).toBe(3000)
    expect(excerptOf('a'.repeat(3000))).not.toHaveProperty('_display_truncated')
    expect(excerptOf('a'.repeat(3000))).not.toHaveProperty('_display_excerpt')
    const over = excerptOf('a'.repeat(3001))
    expect(over._display_truncated).toBe(true)
    expect(over._display_excerpt).toBe('a'.repeat(3000))
    expect(over.content).toBe('a'.repeat(3001))
  })

  it('keeps the newest settled reply full until a newer visible reply settles (TAL-1114)', () => {
    const answer = (id: string, content: string) => ({ role: 'assistant', content, _turn_id: id,
      _anchor_activity_scene: { version: 'activity_scene_v1', activity_rows: [], final_answer: content } })
    const a = answer('A', 'a'.repeat(6000)), older = answer('old', 'o'.repeat(5000))
    const trailing = [
      { role: 'user', content: 'next', _turn_id: 'B' },
      { role: 'assistant', content: 'interim', _interim: true, _turn_id: 'B' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call' }], _turn_id: 'B' },
      { role: 'tool', content: 'result', _turn_id: 'B' },
    ]
    for (const active of ['B', null]) {
      const result = withBodyExcerpts([older, a, ...trailing], active) as Record<string, unknown>[]
      expect(result[0]?._display_truncated).toBe(true)
      expect(result[1]).not.toHaveProperty('_display_excerpt')
      expect(result[1]?._anchor_activity_scene).not.toHaveProperty('final_answer_excerpt')
      expect(result[1]?.content).toBe(a.content)
    }
    const b = answer('B', 'new answer')
    const result = withBodyExcerpts([older, a, ...trailing, b], null) as Record<string, unknown>[]
    expect(result[1]?._display_excerpt).toBe('a'.repeat(3000))
    expect(result[1]?._anchor_activity_scene).toMatchObject({ final_answer_excerpt: 'a'.repeat(3000) })
    expect(result.at(-1)).not.toHaveProperty('_display_excerpt')
    expect(a).not.toHaveProperty('_display_excerpt')
  })

  it('clears stale excerpts without changing stored rows and ignores non-replies (TAL-1114)', () => {
    const answer = { role: 'assistant', content: 'a'.repeat(5000), _turn_id: 'A', _display_truncated: true, _display_excerpt: 'stale',
      _anchor_activity_scene: { final_answer: 'a'.repeat(5000), final_answer_excerpt: 'stale' } }
    const nonReplies = [
      { role: 'assistant', content: '<think>only reasoning</think>' },
      { role: 'assistant', content: 'hidden', display_kind: 'hidden' },
      { role: 'assistant', content: 'silent', _background_silent: true },
      { role: 'assistant', content: 'notice', display_kind: 'failed_turn' },
      { role: 'assistant', content: 'marker', _marker_kind: 'context_compaction' },
      { role: 'assistant', content: 'partial', _partial: true },
    ].map((row, i) => ({ ...row, _turn_id: `other-${i}` }))
    const result = withBodyExcerpts([answer, ...nonReplies], null) as Record<string, unknown>[]
    expect(result[0]).not.toHaveProperty('_display_excerpt')
    expect(result[0]).not.toHaveProperty('_display_truncated')
    expect(result[0]?._anchor_activity_scene).not.toHaveProperty('final_answer_excerpt')
    expect(answer._display_excerpt).toBe('stale')
  })

  it('cuts at the last line break, else the last space, in the second half of the limit', () => {
    expect(excerptOf(`${'x'.repeat(2000)}\n${'y'.repeat(800)} ${'z'.repeat(800)}`)._display_excerpt).toBe('x'.repeat(2000))
    expect(excerptOf(`${'x'.repeat(2500)} ${'y'.repeat(800)}`)._display_excerpt).toBe('x'.repeat(2500))
    // A break that early would leave a stub, so the cut falls on the limit instead.
    expect(excerptOf(`${'x'.repeat(10)}\n${'y'.repeat(5000)}`)._display_excerpt).toBe(`${'x'.repeat(10)}\n${'y'.repeat(2989)}`)
  })

  it('never splits a grapheme cluster at the limit', () => {
    const family = '👨‍👩‍👧'
    const excerpt = String(excerptOf(`${'a'.repeat(2998)}${family}${'b'.repeat(100)}`)._display_excerpt)
    expect(excerpt).toBe('a'.repeat(2998))
  })

  it('reads text parts, covers assistant rows, and skips other roles', () => {
    expect(excerptOf([{ type: 'text', text: 'p'.repeat(3500) }], 'assistant')._display_excerpt).toBe('p'.repeat(3000))
    expect(excerptOf('t'.repeat(5000), 'tool')).not.toHaveProperty('_display_truncated')
  })

  it('stamps a long scene final answer and leaves a short one alone', () => {
    const scene = (final: string) => ({ version: 'activity_scene_v1', activity_rows: [], final_answer: final })
    const [long, short] = withBodyExcerpts([{ role: 'assistant', content: 'x', _anchor_activity_scene: scene('f'.repeat(3200)) }, { role: 'assistant', content: 'y', _anchor_activity_scene: scene('ok') }], null) as unknown as Record<string, Record<string, unknown>>[]
    expect(long?._anchor_activity_scene?.final_answer_excerpt).toBe('f'.repeat(3000))
    expect(long?._anchor_activity_scene?.final_answer).toBe('f'.repeat(3200))
    expect(long).not.toHaveProperty('_display_truncated')
    expect(short?._anchor_activity_scene).not.toHaveProperty('final_answer_excerpt')
  })

  it('leaves the running turn alone and returns copies', () => {
    const rows = [{ role: 'user', content: 'u'.repeat(4000), _turn_id: 'run' }, { role: 'assistant', content: 'a'.repeat(4000), _turn_id: 'done' }]
    const out = withBodyExcerpts(rows, 'run') as Record<string, unknown>[]
    expect(out[0]).toEqual(rows[0])
    expect(out[1]).not.toHaveProperty('_display_truncated')
    expect(rows[1]).not.toHaveProperty('_display_truncated')
  })
})

describe('link preview URL (TAL-2504)', () => {
  const previewOf = (content: unknown, role = 'user'): unknown => (withBodyExcerpts([{ role, content }], null, null)[0] as Record<string, unknown>)._link_preview_url

  it.each([
    ['prose', 'Read https://example.com/docs for details.', 'https://example.com/docs'],
    ['first URL wins', 'First https://first.example/path, then https://second.example/path.', 'https://first.example/path'],
    ['a Markdown link', 'Open [the docs](https://docs.example/guide).', 'https://docs.example/guide'],
    ['a Markdown link destination as written', 'Get [download](https://example.com/file?token=abc_).', 'https://example.com/file?token=abc_'],
    ['a titled Markdown link', 'See [docs](https://docs.example/a_(b) "Docs").', 'https://docs.example/a_(b)'],
    ['adjacent Markdown links', 'See [one](https://first.example/a),[two](https://second.example/b).', 'https://first.example/a'],
    ['a URL as its own link text', 'See [https://docs.example/a](https://docs.example/a).', 'https://docs.example/a'],
    ['unopened closing parentheses', `Read (https://example.test/page${')'.repeat(20)}.`, 'https://example.test/page'],
    ['balanced parentheses', 'See https://en.example/wiki/Foo_(bar) now', 'https://en.example/wiki/Foo_(bar)'],
    ['inline code', 'Do not preview `https://internal.example/token`; use https://public.example instead.', 'https://public.example'],
    ['a double-backtick span', 'Skip ``a ` https://internal.example`` then https://public.example', 'https://public.example'],
    ['an unclosed backtick', 'A stray ` then https://public.example', 'https://public.example'],
    ['fenced code', 'Before\n```json\n{"url": "https://internal.example/token"}\n```\nAfter https://public.example', 'https://public.example'],
    ['a tilde fence', '~~~\nhttps://internal.example\n~~~\nhttps://public.example', 'https://public.example'],
    ['an unclosed fence', 'Before\n```\nhttps://internal.example', undefined],
    ['indented code', '    https://internal.example\n\thttps://tab.example\nhttps://public.example', 'https://public.example'],
    ['JSON lines', '{"url": "https://json.example"}\n["https://array.example"]\n"key": "https://key.example"', undefined],
    ['log levels', 'ERROR failed to fetch https://logs.example/error\nwarning: retry https://warn.example', undefined],
    ['timestamps', '2026-11-20T10:00:00Z GET https://time.example\n[10:00:00] https://clock.example', undefined],
    ['stack frames', 'at fetchThing (https://stack.example/app.js:10:2)\n#0 https://frame.example\nTraceback https://tb.example\nFile "x.py", line 3 https://py.example', undefined],
    ['shell prompts', '$ open https://shell.example\n% open https://zsh.example', undefined],
    ['declarations', 'let callbackURL = "https://code.example/callback"\nString url = "https://java.example"', undefined],
    ['curl, wget and git lines', 'curl https://api.example\nwget https://get.example\ngit clone https://git.example/repo', undefined],
    ['non-web schemes', 'Open file:///tmp/report.txt, ssh://server.test, and talaria://session/1.', undefined],
    ['text parts', [{ type: 'text', text: 'Parts https://parts.example' }], 'https://parts.example'],
  ])('%s', (_name, content, expected) => {
    expect(previewOf(content)).toBe(expected)
  })

  it('marks settled user and assistant rows only, never an excerpted, tool or running row', () => {
    const url = 'See https://example.test/page'
    const rows = [
      { role: 'user', content: url, _turn_id: 'A' },
      { role: 'assistant', content: `${url} ${'a'.repeat(4000)}`, _turn_id: 'A' },
      { role: 'tool', content: url, _turn_id: 'A' },
      { role: 'assistant', content: url, _turn_id: 'A' },
      { role: 'user', content: url, _turn_id: 'run' },
      { role: 'assistant', content: url, _turn_id: 'run' },
    ]
    const out = withBodyExcerpts(rows, 'run', null) as Record<string, unknown>[]
    expect(out.map((m) => m._link_preview_url ?? null)).toEqual(['https://example.test/page', null, null, 'https://example.test/page', null, null])
    expect(out[1]?._display_truncated).toBe(true)
    expect(rows[0]).not.toHaveProperty('_link_preview_url')
  })

  it('drops a stale stamp from a stored row', () => {
    const [out] = withBodyExcerpts([{ role: 'user', content: 'no link', _link_preview_url: 'https://stale.example' }], null, null) as Record<string, unknown>[]
    expect(out).not.toHaveProperty('_link_preview_url')
  })
})

describe('withDisplayMedia (TAL-186)', () => {
  const project = (text: string) => (text.includes('MEDIA:') ? { text: text.replaceAll('MEDIA:/tmp/a.png', '![a.png](u)'), media: [{ url: 'u', name: 'a.png', mime: 'image/png', kind: 'image' as const, preview: 'image' as const, preview_too_large: false }] } : null)

  it('projects assistant content, the scene final answer and prose rows, and nothing else', () => {
    const scene = { version: 'activity_scene_v1', final_answer: 'Done MEDIA:/tmp/a.png', activity_rows: [{ row_id: 'p', role: 'prose', text: 'First MEDIA:/tmp/a.png' }, { row_id: 'q', role: 'prose', text: 'plain' }, { row_id: 't', role: 'tool', text: 'MEDIA:/tmp/a.png' }] }
    const rows = [{ role: 'user', content: 'MEDIA:/tmp/a.png' }, { role: 'assistant', content: 'Done MEDIA:/tmp/a.png', _anchor_activity_scene: scene }, { role: 'assistant', content: 'plain' }]
    const [user, reply, plainReply] = withDisplayMedia(rows, project) as Record<string, unknown>[]
    expect(user).toBe(rows[0])
    expect(plainReply).toBe(rows[2])
    expect(reply).toMatchObject({ content: 'Done MEDIA:/tmp/a.png', _display_content: 'Done ![a.png](u)', _media: [{ url: 'u' }] })
    const projected = reply?._anchor_activity_scene as Record<string, unknown>
    expect(projected).toMatchObject({ final_answer: 'Done MEDIA:/tmp/a.png', final_answer_display: 'Done ![a.png](u)', final_answer_media: [{ url: 'u' }] })
    const [prose, plain, tool] = projected.activity_rows as Record<string, unknown>[]
    expect(prose).toMatchObject({ text: 'First MEDIA:/tmp/a.png', display_text: 'First ![a.png](u)', media: [{ url: 'u' }] })
    expect(plain).not.toHaveProperty('display_text')
    expect(tool).not.toHaveProperty('display_text')
    expect(rows[1]).not.toHaveProperty('_display_content')
  })

  it('cuts body excerpts from the display text', () => {
    // The content fits the limit; its display text, with a long media URL, does not.
    const url = 'u'.repeat(100)
    const long = `${'w'.repeat(2900)} MEDIA:/tmp/a.png`
    const scene = { version: 'activity_scene_v1', activity_rows: [], final_answer: long }
    const longProject = (text: string) => ({ text: text.replace('MEDIA:/tmp/a.png', `![a.png](${url})`), media: [] })
    const [reply] = withBodyExcerpts(withDisplayMedia([{ role: 'assistant', content: long, _anchor_activity_scene: scene }], longProject), null, null) as Record<string, unknown>[]
    expect(reply?._display_truncated).toBe(true)
    expect(reply?._display_excerpt).toBe('w'.repeat(2900))
    expect((reply?._anchor_activity_scene as Record<string, unknown>).final_answer_excerpt).toBe('w'.repeat(2900))
  })
})

describe('mergeSessionMessagesAppendOnly truncation watermark (TAL-504)', () => {
  const msg = (role: string, content: string, timestamp: number) => ({ role, content, timestamp })
  const contents = (rows: { content?: unknown }[]) => rows.map((m) => m.content)
  const state = [msg('user', 'u1', 100), msg('assistant', 'a1', 101), msg('user', 'u2', 102), msg('assistant', 'a2', 103), msg('user', 'u3', 104), msg('assistant', 'a3', 105)]

  it('keeps the deleted tail out while the sidecar has not advanced past the watermark', () => {
    expect(contents(mergeSessionMessagesAppendOnly(state.slice(0, 2), state, { truncationWatermark: 101 }))).toEqual(['u1', 'a1'])
  })

  it('keeps only rows at or before the watermark for an empty sidecar (Python test_core_a_not_advanced_watermark_equals_boundary_does_not_resurrect)', () => {
    const db = [msg('user', 'u1', 50), msg('assistant', 'a1', 51), msg('user', 'deleted-u2', 100), msg('assistant', 'deleted-a2', 101), msg('user', 'deleted-u3', 150), msg('assistant', 'deleted-a3', 151)]
    expect(contents(mergeSessionMessagesAppendOnly([], db, { truncationWatermark: 51 }))).toEqual(['u1', 'a1'])
  })

  it('merges state rows newer than the sidecar once the sidecar has advanced past the watermark', () => {
    const sidecar = [msg('user', 'u1', 100), msg('assistant', 'a1', 101), msg('user', 'after edit', 200)]
    const db = [...state, msg('user', 'after edit', 200), msg('assistant', 'CLI reply', 201)]
    expect(contents(mergeSessionMessagesAppendOnly(sidecar, db, { truncationWatermark: 101 }))).toEqual(['u1', 'a1', 'after edit', 'CLI reply'])
  })

  it('keeps state rows newer than a compression watermark, which marks compressed rows rather than a cut', () => {
    expect(contents(mergeSessionMessagesAppendOnly(state.slice(0, 2), state, { truncationWatermark: 101, compressedWatermark: true }))).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3'])
  })

  it('appends id-less rows stamped after the cut, and only those (TAL-998)', () => {
    const db = [...state, msg('user', 'at the cut', 150), msg('user', 'after the cut', 200), msg('assistant', 'CLI reply', 201)]
    expect(contents(mergeSessionMessagesAppendOnly(state.slice(0, 2), db, { truncationWatermark: 101, truncationCutAt: 150 }))).toEqual(['u1', 'a1', 'after the cut', 'CLI reply'])
    expect(contents(mergeSessionMessagesAppendOnly([], db, { truncationWatermark: 0, truncationCutAt: 150 }))).toEqual(['after the cut', 'CLI reply'])
    expect(contents(mergeSessionMessagesAppendOnly([], db, { truncationWatermark: 101, truncationCutAt: 150 }))).toEqual(['u1', 'a1', 'after the cut', 'CLI reply'])
    // Without the field (a cut before TAL-998), the rules are unchanged.
    expect(contents(mergeSessionMessagesAppendOnly(state.slice(0, 2), db, { truncationWatermark: 101 }))).toEqual(['u1', 'a1'])
    expect(contents(mergeSessionMessagesAppendOnly([], db, { truncationWatermark: 0 }))).toEqual([])
  })
})

describe('assistant display text (TAL-302)', () => {
  it('splits every inline thinking form out of the text, anywhere and unterminated', () => {
    expect(splitDisplayText('<think>plan</think>Answer')).toEqual(['Answer', 'plan'])
    expect(splitDisplayText('Intro <thinking>mid</thinking>end')).toEqual(['Intro end', 'mid'])
    expect(splitDisplayText('<|channel|>thought\nhmm<channel|>Yes')).toEqual(['Yes', 'hmm'])
    expect(splitDisplayText('<|turn|>thinking\nplan<turn|>Done')).toEqual(['Done', 'plan'])
    expect(splitDisplayText('Answer <think>still')).toEqual(['Answer', 'still'])
    expect(splitDisplayText('<think>a</think>One <think>b</think>Two')).toEqual(['One Two', 'a\n\nb'])
    expect(splitDisplayText('no tags\n')).toEqual(['no tags', ''])
    // Any case and attributes, as providers emit them.
    expect(splitDisplayText('<think type="analysis">plan</think>Answer')).toEqual(['Answer', 'plan'])
    expect(splitDisplayText('<THINK>plan</THINK>Answer')).toEqual(['Answer', 'plan'])
    expect(splitDisplayText('<|CHANNEL|>thought\nhmm<channel|>Yes')).toEqual(['Yes', 'hmm'])
    expect(splitDisplayText('<|turn|>thinking\nplan<TURN|>Done')).toEqual(['Done', 'plan'])
    expect(splitDisplayText('<think-tank>is prose')).toEqual(['<think-tank>is prose', ''])
    // A tag written as Markdown code is prose, inline or fenced, even unterminated.
    expect(splitDisplayText('Use `<think>` and `<function_calls>` tags.')).toEqual(['Use `<think>` and `<function_calls>` tags.', ''])
    expect(splitDisplayText('<think>real</think>See:\n```\n<think>\n```')).toEqual(['See:\n```\n<think>\n```', 'real'])
    expect(splitDisplayText('Open fence:\n```\n<thinking>')).toEqual(['Open fence:\n```\n<thinking>', ''])
    expect(splitDisplayText('Open fence:\n```\nline\n<thinking>')).toEqual(['Open fence:\n```\nline\n<thinking>', ''])
    // A stray backtick pairs with nothing across a paragraph break.
    expect(splitDisplayText('A ` tick.\n\n<think>plan</think>Answer `x`')).toEqual(['A ` tick.\n\nAnswer `x`', 'plan'])
  })

  it('ships clean content and one reasoning string, idempotently, and leaves other rows and the input alone', () => {
    const raw = { role: 'assistant', content: '<think>inline</think>Answer <tool_call>{}</tool_call>', reasoning_content: 'shared', reasoning: 'shared', thinking: 'extra' }
    const once = normalizeAssistantDisplay(raw)
    expect(once).toEqual({ role: 'assistant', content: 'Answer', reasoning: 'shared\n\nextra\n\ninline' })
    expect(normalizeAssistantDisplay(once)).toEqual(once)
    expect(raw.reasoning_content).toBe('shared')
    const user = { role: 'user', content: '<think>x</think>' }
    expect(normalizeAssistantDisplay(user)).toBe(user)
    expect(normalizeAssistantDisplay({ role: 'assistant', content: 'plain' })).toEqual({ role: 'assistant', content: 'plain' })
    // Text nothing was taken out of keeps its exact whitespace, in a string and in a text part.
    expect(normalizeAssistantDisplay({ role: 'assistant', content: '    indented code\n' }).content).toBe('    indented code\n')
    expect(normalizeAssistantDisplay({ role: 'assistant', content: [{ type: 'text', text: ' plain ' }] }).content).toEqual([{ type: 'text', text: ' plain ' }])
  })

  it('moves typed thinking parts and a listed reasoning field into reasoning', () => {
    expect(normalizeAssistantDisplay({ role: 'assistant', content: [{ type: 'thinking', thinking: 'typed' }, { type: 'text', text: '<think>part</think>Answer' }, { type: 'image_url', image_url: { url: 'x' } }], reasoning: [{ type: 'text', text: 'listed' }] }))
      .toEqual({ role: 'assistant', content: [{ type: 'text', text: 'Answer' }, { type: 'image_url', image_url: { url: 'x' } }], reasoning: 'listed\n\ntyped\n\npart' })
    // A reasoning part already contained in a longer one (a settled row merged its inline thinking) shows once.
    expect(normalizeAssistantDisplay({ role: 'assistant', content: 'A', reasoning_content: 'plan', reasoning: 'plan\n\ninline' })).toEqual({ role: 'assistant', content: 'A', reasoning: 'plan\n\ninline' })
    // Text that merely occurs inside another part is still its own reasoning.
    expect(normalizeAssistantDisplay({ role: 'assistant', content: 'A', reasoning_content: 'Yes', reasoning: 'Yes, it exists.' })).toEqual({ role: 'assistant', content: 'A', reasoning: 'Yes\n\nYes, it exists.' })
  })
})

describe('scheduled task prompts (TAL-2638)', () => {
  const { cases, prompt } = cronPrompts
  const marked = (content: string, role = 'user') => (withMarkerKinds([{ role, content }], {}) as Record<string, unknown>[])[0]

  it('shows a cron run\'s prompt as the job\'s own text and loaded skills, keeping the stored content', () => {
    // The recording stays on a release Web supports; re-record it with its generator when the window drops it.
    expect(agentSupport.releases.map((release) => release.sourceRevision)).toContain(cronPrompts.agentRevision)
    const expected: [string, string[]][] = [[cases.plain, []], [cases.skills, ['daily-brief', 'inbox-triage']], [cases.bundle, ['daily-brief', 'inbox-triage']], [cases.missing, ['daily-brief']]]
    for (const [content, skills] of expected) {
      expect(marked(content), content.slice(0, 80)).toEqual({ role: 'user', content, _marker_kind: 'scheduled_task', _marker_body: prompt, _marker_skills: skills })
    }
  })

  it('names at most 50 loaded skills however many a crafted prompt lists', () => {
    const bundle = cases.bundle.replace('Skills loaded: daily-brief, inbox-triage', `Skills loaded: ${'s,'.repeat(100_000)}`)
    const single = `${'[IMPORTANT: The user has invoked the "s" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]\n\n'.repeat(200)}${cases.skills.slice(cases.skills.indexOf('\nThe user has provided'))}`
    for (const content of [bundle, single]) expect(marked(content)!._marker_skills).toHaveLength(50)
  })

  it('collapses a long job text, not the skills loaded before it', () => {
    const excerpt = (body: string) => withBodyExcerpts([{ role: 'user', content: `${'s'.repeat(4000)}${body}`, _marker_kind: 'scheduled_task', _marker_body: body }], null, null)[0] as Record<string, unknown>
    expect(excerpt('Short job.')).not.toHaveProperty('_display_truncated')
    expect(excerpt('j'.repeat(3001))).toMatchObject({ _display_truncated: true, _display_excerpt: 'j'.repeat(3000) })
  })

  it('leaves prose and other skill turns as messages', () => {
    const hint = cases.plain.slice(0, cases.plain.indexOf('\n\n'))
    const skillTurn = cases.skills.slice(0, cases.skills.indexOf('[IMPORTANT: You are running')) + 'Summarize the repo.'
    for (const [content, role] of [[`Why does my job say ${hint}`, 'user'], [skillTurn, 'user'], [hint, 'user'], [cases.plain, 'assistant']] as const) {
      expect(marked(content, role), content.slice(0, 80)).toEqual({ role, content })
    }
  })
})

describe('compaction markers (TAL-305)', () => {
  const TASKS = '[Your active task list was preserved across context compression]'

  it('classifies both marker kinds with one rule', () => {
    const cases: [Record<string, unknown>, string | null][] = [
      [{ role: 'user', content: '[CONTEXT COMPACTION] Earlier turns were summarised.' }, 'context_compaction'],
      [{ role: 'user', content: ' \n[Context Compaction — reference only] lower' }, 'context_compaction'],
      [{ role: 'assistant', content: '[context compaction] summary' }, 'context_compaction'],
      [{ role: 'user', content: [{ type: 'text', text: '[CONTEXT COMPACTION] in parts' }] }, 'context_compaction'],
      [{ role: 'system', content: '', _compaction_marker: true }, 'context_compaction'],
      [{ role: 'user', content: 'x', _compression_marker: true }, 'context_compaction'],
      [{ role: 'user', content: 'x', _context_compression_marker: true }, 'context_compaction'],
      [{ role: 'user', content: `${TASKS}\n- [ ] ship it` }, 'preserved_task_list'],
      [{ role: 'user', content: `  ${TASKS.toUpperCase()} tasks` }, 'preserved_task_list'],
      // Prose about compaction, a tool result, and an assistant echo of the task-list line are ordinary messages.
      [{ role: 'assistant', content: 'Context compaction is how the Agent shortens history.' }, null],
      [{ role: 'user', content: 'context compaction, explain it' }, null],
      [{ role: 'tool', content: '[CONTEXT COMPACTION] output' }, null],
      [{ role: 'assistant', content: `${TASKS} tasks` }, null],
      [{ role: 'user', content: 'Hello' }, null],
    ]
    for (const [message, kind] of cases) expect(markerKind(message), JSON.stringify(message)).toBe(kind)
  })

  it('stamps the kind, and the task list without its marker line, on copies', () => {
    const rows = [
      { role: 'user', content: '[CONTEXT COMPACTION] summary' },
      { role: 'user', content: `  ${TASKS}\n- [ ] one\n- [x] two  ` },
      { role: 'assistant', content: 'Context compaction is fine.' },
    ]
    const out = withMarkerKinds(rows, {}) as Record<string, unknown>[]
    expect(out[0]).toEqual({ ...rows[0], _marker_kind: 'context_compaction' })
    expect(out[1]).toEqual({ ...rows[1], _marker_kind: 'preserved_task_list', _marker_body: '- [ ] one\n- [x] two' })
    expect(out[2]).toBe(rows[2])
    expect(rows[0]).not.toHaveProperty('_marker_kind')
  })

  it('stamps the Agent\'s failed-turn boundary as a notice once per turn and hides its scaffold rows (TAL-815)', () => {
    const partial = 'This turn did not complete. Some actions may already have run; verify their effects before resending.'
    const rows = [
      { role: 'user', content: 'web turn', _turn_id: 'web' },
      { role: 'assistant', content: '**Error:** boom', _error: true, _turn_id: 'web' },
      { role: 'assistant', content: partial, display_kind: 'failed_turn', _turn_id: 'web' },
      { role: 'user', content: 'cli turn', _turn_id: 'cli' },
      { role: 'user', content: '  [System: continue]', _turn_id: 'cli' },
      // A boundary written before the Agent typed it is recognized by its exact copy, as the Agent's own read side does.
      { role: 'assistant', content: ` ${partial} `, _turn_id: 'cli' },
      { role: 'assistant', content: `Quoting: ${partial}`, _turn_id: 'cli' },
      // A typed `[System:` row is the Agent's timeline entry, not scaffolding.
      { role: 'user', content: '[System: The active model changed.]', display_kind: 'model_switch', _turn_id: 'cli' },
      // TAL-1261: the Agent's late language-server note (`agent/turn_stop_gates.py`), untyped like `[System:`.
      { role: 'user', content: '[System note: the language server reported problems in files you edited this turn, after those tool results had returned. Fix them if they are real, then give your final answer.]\n\nsrc/a.ts: 1 error', _turn_id: 'cli' },
    ]
    const out = withMarkerKinds(rows, {}) as Record<string, unknown>[]
    // Web's own error row already reports the web turn, so the Agent's copy is hidden there.
    expect(out[2]).toEqual({ ...rows[2], display_kind: 'hidden' })
    expect(out[2]).not.toHaveProperty('_notice_kind')
    expect(out[4]).toEqual({ ...rows[4], display_kind: 'hidden' })
    expect(out[5]).toEqual({ ...rows[5], _notice_kind: 'failed_turn' })
    expect(out[8]).toEqual({ ...rows[8], display_kind: 'hidden' })
    for (const i of [0, 1, 3, 6, 7]) expect(out[i]).toBe(rows[i])
  })

  it('hides the Agent\'s interrupt notice and its compaction copy, never an interrupted reply (TAL-2620)', () => {
    const waiting = 'Operation interrupted: waiting for model response (14.7s elapsed).'
    const cases: [Record<string, unknown>, boolean][] = [
      [{ role: 'assistant', content: waiting, display_metadata: { interrupted: true } }, true],
      [{ role: 'assistant', content: `Operation interrupted.\n${waiting}` }, true],
      [{ role: 'assistant', content: 'Operation interrupted: handling API error (APIError: upstream (502) closed).' }, true],
      [{ role: 'assistant', content: 'Operation interrupted during retry (empty response, attempt 2/3).' }, true],
      [{ role: 'assistant', content: 'Operation interrupted means the process was cancelled before completion.' }, false],
      [{ role: 'assistant', content: 'Partial answer the model streamed before the stop.', display_metadata: { interrupted: true } }, false],
      [{ role: 'assistant', content: 'The log said Operation interrupted: waiting for model response.' }, false],
      [{ role: 'assistant', content: `${waiting}\nThen the real reply.` }, false],
    ]
    const out = withMarkerKinds(cases.map(([row]) => row), {})
    cases.forEach(([row, hidden], i) => { expect(out[i], String(row.content)).toEqual(hidden ? { ...row, display_kind: 'hidden' } : row) })
  })

  it('never counts the Agent\'s failed-turn boundary as the turn\'s answer (TAL-815)', () => {
    const boundary = { role: 'assistant', content: 'Your request was not processed. Send it again if you still want me to carry it out.', display_kind: 'failed_turn' }
    expect(assistantReplyAdded([{ role: 'user', content: 'go' }, boundary])).toBe(false)
    expect(sessionLacksFinalAssistantAnswer([{ role: 'user', content: 'go' }, boundary])).toBe(true)
    expect(assistantReplyAdded([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'Done.' }, boundary])).toBe(true)
  })

  it("keeps an earlier compaction's row in place and drops the model context's markers of either case (TAL-1566)", () => {
    const previous = [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }, { role: 'user', content: '[context compaction] old summary', message_id: 'agent:row-7', _state_db_row_id: 7, timestamp: 3 }]
    const result = [...previous.slice(0, 2), { role: 'user', content: '[CONTEXT COMPACTION] new summary' }, { role: 'user', content: 'Next' }, { role: 'assistant', content: 'Context compaction is a summary step.' }]
    const merged = mergeDisplayMessagesAfterAgentResult(previous, result.slice(2), 'Next', { turnId: 'next' })
    expect(merged.map((m) => [m.role, m.content])).toEqual([['user', 'Hi'], ['assistant', 'Hello'], ['marker', '[context compaction] old summary'], ['user', 'Next'], ['assistant', 'Context compaction is a summary step.']])
    expect(merged[2]).toEqual({ role: 'marker', content: '[context compaction] old summary', message_id: 'agent:row-7', timestamp: 3, _marker_kind: 'context_compaction' })
    // The row survives the turn after that one too.
    const again = mergeDisplayMessagesAfterAgentResult(merged, [{ role: 'user', content: 'More' }, { role: 'assistant', content: 'Sure.' }], 'More', { turnId: 'more' })
    expect(again.map((m) => m.content)).toEqual(['Hi', 'Hello', '[context compaction] old summary', 'Next', 'Context compaction is a summary step.', 'More', 'Sure.'])
  })
})

describe('absorbed durable identity (TAL-1019)', () => {
  it.each([1, null])('keeps distinct tool results that reuse a UID with marker %s', (stateDbSeenId) => {
    const prior = { role: 'tool', content: 'old result', timestamp: 100, tool_call_id: 'call-old', _state_db_row_id: 1, _state_db_message_uid: 'reused' }
    const next = { ...prior, content: 'new result', timestamp: 200, tool_call_id: 'call-new', _state_db_row_id: 2 }
    expect(mergeSessionMessagesAppendOnly([prior], [next], { stateDbSeenId })).toEqual([prior, next])
  })

  it('does not discard a new carrier just because one absorbed constituent is already local', () => {
    const prior = { role: 'user', content: 'earlier prefix', timestamp: 100, message_uid: 'already' }
    const next = { role: 'user', content: 'new request', timestamp: 200, _state_db_row_id: 2, _state_db_message_uid: 'carrier', _absorbed_message_uids: ['already'] }
    expect(mergeSessionMessagesAppendOnly([prior], [next], { stateDbSeenId: 1 })).toEqual([prior, next])
    const extended = { ...next, _state_db_message_uid: 'already', _absorbed_message_uids: ['new-occurrence'] }
    expect(mergeSessionMessagesAppendOnly([prior], [extended], { stateDbSeenId: 1 })).toEqual([prior, extended])
  })

  it.each([42, null])('keeps absorbed numeric rows represented with seen marker %s', (stateDbSeenId) => {
    const prompt = { role: 'user', content: 'Background prefix\ncontinue', timestamp: 100, _absorbed_row_ids: [43, 44] }
    const reply = { role: 'assistant', content: 'Done', timestamp: 101 }
    const duplicate = { role: 'user', content: 'continue', timestamp: 200, _state_db_row_id: 43 }
    const secondAbsorbed = { ...duplicate, _state_db_row_id: 44 }
    const repeated = { ...duplicate, timestamp: 201, _state_db_row_id: 45 }
    const concurrent = { role: 'user', content: 'CLI work', timestamp: 201, _state_db_row_id: 46 }
    const local = [prompt, reply]
    expect(mergeSessionMessagesAppendOnly(local, [duplicate, secondAbsorbed, repeated, concurrent], { stateDbSeenId })).toEqual([...local, repeated, concurrent])
  })

  it.each([42, null])('keeps absorbed UID rows represented with seen marker %s', (stateDbSeenId) => {
    const prompt = { role: 'user', content: 'Notification prefix', timestamp: 100, message_uid: 'carrier', _absorbed_message_uids: ['absorbed'] }
    const reply = { role: 'assistant', content: 'Verified', timestamp: 101 }
    const duplicate = { role: 'user', content: 'Background result', timestamp: 200, _state_db_message_uid: 'absorbed', _state_db_row_id: 43 }
    const repeated = { ...duplicate, timestamp: 201, _state_db_message_uid: 'independent', _state_db_row_id: 44 }
    expect(mergeSessionMessagesAppendOnly([prompt, reply], [duplicate, repeated], { stateDbSeenId })).toEqual([prompt, reply, repeated])
    // Older databases can supply a UID without numeric row IDs.
    const uidOnly = { ...duplicate, _state_db_row_id: undefined }
    expect(mergeSessionMessagesAppendOnly([prompt, reply], [uidOnly], { stateDbSeenId })).toEqual([prompt, reply])
  })

  it('preserves authored edits and ignores malformed absorption metadata', () => {
    const local = [{ role: 'user', content: 'old', timestamp: 100, _absorbed_row_ids: ['43', null], _absorbed_message_uids: [null, 7, ''], message_uid: 'same' }]
    const changed = { role: 'user', content: 'edited', timestamp: 200, _state_db_row_id: 43, _state_db_message_uid: 'same', _state_db_authored_change: true }
    expect(mergeSessionMessagesAppendOnly(local, [changed], { stateDbSeenId: 42 })).toEqual([...local, changed])
  })

  it('retains exact-copy matching when an older database cannot supply UIDs', () => {
    const prompt = { role: 'user', content: 'continue', timestamp: 100, message_uid: 'agent-only' }
    const copy = { role: 'user', content: 'continue', timestamp: 100, _state_db_row_id: 43 }
    expect(mergeSessionMessagesAppendOnly([prompt], [copy], { stateDbSeenId: 42 })).toEqual([prompt])
  })

  it('scopes numeric absorption to a generation while UIDs survive database replacement', () => {
    const prompt = { role: 'user', content: 'merged', timestamp: 100, _absorbed_row_ids: [1], _absorbed_message_uids: ['absorbed'], _state_db_generation: 'old' }
    const newRow = { role: 'user', content: 'new CLI', timestamp: 200, _state_db_row_id: 1, _state_db_generation: 'new' }
    const sameOccurrence = { ...newRow, _state_db_message_uid: 'absorbed' }
    expect(mergeSessionMessagesAppendOnly([prompt], [newRow])).toEqual([prompt, newRow])
    expect(mergeSessionMessagesAppendOnly([prompt], [sameOccurrence])).toEqual([prompt])
    expect(mergeSessionMessagesAppendOnly([prompt], [{ ...newRow, _state_db_generation: 'old' }])).toEqual([prompt])
    const unknownGeneration = { ...prompt, _state_db_generation: undefined }
    expect(mergeSessionMessagesAppendOnly([unknownGeneration], [newRow], { stateDbSeenId: 0 })).toEqual([unknownGeneration, newRow])
  })
})

describe('mergeSessionMessagesAppendOnly by state.db row id (TAL-493)', () => {
  const row = (id: number, role: string, content: string, timestamp: number) => ({ role, content, timestamp, _state_db_row_id: id })
  const contents = (rows: { content?: unknown }[]) => rows.map((m) => m.content)
  const sidecar = [{ role: 'user', content: 'u1', timestamp: 100 }, { role: 'assistant', content: 'a1', timestamp: 101 }, { role: 'user', content: 'web', timestamp: 300 }, { role: 'assistant', content: 'web reply', timestamp: 301 }]

  it('appends a row committed after the last read even when it is stamped before the newest local row', () => {
    const state = [row(1, 'user', 'u1', 100), row(2, 'assistant', 'a1', 101), row(3, 'user', 'late CLI', 200), row(4, 'assistant', 'late CLI reply', 201)]
    expect(contents(mergeSessionMessagesAppendOnly(sidecar, state, { stateDbSeenId: 2 }))).toEqual(['u1', 'a1', 'web', 'web reply', 'late CLI', 'late CLI reply'])
  })

  it('appends a row stamped at or before a truncation or compression watermark once its id is past the boundary', () => {
    const state = [row(1, 'user', 'u1', 100), row(2, 'assistant', 'a1', 101), row(5, 'user', 'late', 99)]
    for (const compressedWatermark of [false, true]) expect(contents(mergeSessionMessagesAppendOnly(sidecar.slice(0, 2), state, { truncationWatermark: 101, compressedWatermark, stateDbSeenId: 2 }))).toEqual(['u1', 'a1', 'late'])
    expect(contents(mergeSessionMessagesAppendOnly([], state, { truncationWatermark: 0, stateDbSeenId: 2 }))).toEqual(['late'])
  })

  it('never replays a row the boundary covered, whatever its timestamp', () => {
    const state = [row(1, 'user', 'u1', 100), row(2, 'assistant', 'a1', 101), row(3, 'user', 'cut', 500), row(4, 'assistant', 'cut reply', 501)]
    expect(contents(mergeSessionMessagesAppendOnly(sidecar, state, { truncationWatermark: 101, stateDbSeenId: 4 }))).toEqual(['u1', 'a1', 'web', 'web reply'])
    expect(contents(mergeSessionMessagesAppendOnly([], state, { stateDbSeenId: 4 }))).toEqual([])
  })

  it('skips a new row the sidecar already holds', () => {
    expect(contents(mergeSessionMessagesAppendOnly(sidecar, [row(7, 'user', 'web', 300), row(8, 'assistant', 'CLI', 302)], { stateDbSeenId: 6 }))).toEqual(['u1', 'a1', 'web', 'web reply', 'CLI'])
  })

  it('keeps every distinct new row, matching each local row at most once', () => {
    const twins = [row(7, 'user', 'ok', 400), row(8, 'user', 'ok', 400)]
    expect(contents(mergeSessionMessagesAppendOnly(sidecar, twins, { stateDbSeenId: 6 }))).toEqual(['u1', 'a1', 'web', 'web reply', 'ok', 'ok'])
    // One local copy stands for one state row: by its id when it carries one, else by its key.
    expect(contents(mergeSessionMessagesAppendOnly([...sidecar, { role: 'user', content: 'ok', timestamp: 400 }], twins, { stateDbSeenId: 6 }))).toEqual(['u1', 'a1', 'web', 'web reply', 'ok', 'ok'])
    expect(contents(mergeSessionMessagesAppendOnly([...sidecar, row(8, 'user', 'ok', 400)], twins, { stateDbSeenId: 6 }))).toEqual(['u1', 'a1', 'web', 'web reply', 'ok', 'ok'])
  })

  it('lets a covered row match its local copy before a newer duplicate does', () => {
    const local = [...sidecar, { role: 'user', content: 'ok', timestamp: 400 }]
    expect(contents(mergeSessionMessagesAppendOnly(local, [row(3, 'user', 'ok', 400), row(7, 'user', 'ok', 400)], { stateDbSeenId: 6 }))).toEqual(['u1', 'a1', 'web', 'web reply', 'ok', 'ok'])
  })

  // TAL-3604
  it.each([
    ['row ids', (list: ReturnType<typeof row>[]) => list],
    ['no row ids', (list: ReturnType<typeof row>[]) => list.map(({ role, content, timestamp }) => ({ role, content, timestamp }))],
  ] as const)('covers the rows up to the newest one the transcript holds without a marker, with %s', (_name, shape) => {
    // The Agent stamped its copies of the Web turn itself, and the chat never showed row 4 of it.
    const state = [row(1, 'user', 'u1', 100), row(2, 'assistant', 'a1', 101), row(3, 'user', 'web', 298), row(4, 'assistant', 'unreported work', 299), row(5, 'assistant', 'web reply', 300), row(6, 'user', 'web', 200), row(7, 'assistant', 'late reply', 201)]
    expect(contents(mergeSessionMessagesAppendOnly(sidecar, shape(state)))).toEqual(['u1', 'a1', 'web', 'web reply', 'web', 'late reply'])
    // A transcript that holds none of them covers none.
    expect(contents(mergeSessionMessagesAppendOnly([{ role: 'user', content: 'other', timestamp: 400 }], shape(state)))).toHaveLength(8)
  })

  it('matches a copy an older release saved without its id to the row of its own turn only (TAL-3604)', () => {
    const held = row(1, 'user', 'earlier', 50), typed = { role: 'user', content: 'continue', timestamp: 100 }, reply = { role: 'assistant', content: 'done', timestamp: 110 }
    // Another client's rows from after the copy was saved, one with its text.
    expect(contents(mergeSessionMessagesAppendOnly([held, typed], [held, row(2, 'assistant', 'new work', 101), row(3, 'user', 'continue', 102)]))).toEqual(['earlier', 'continue', 'new work', 'continue'])
    // The turn's own rows, with a tool round the copy left out, after a row another client committed before them.
    const state = [held, row(2, 'assistant', 'before the turn', 90), row(3, 'user', 'continue', 99), row(4, 'tool', 'output', 105), row(5, 'assistant', 'done', 109), row(6, 'user', 'late CLI', 108)]
    expect(contents(mergeSessionMessagesAppendOnly([held, typed, reply], state))).toEqual(['earlier', 'continue', 'done', 'before the turn', 'late CLI'])
  })

  it('recognizes the rows of a replaced database without a marker (TAL-3604)', () => {
    const local = [row(11, 'user', 'u1', 100), row(12, 'tool', 'output', 101), row(13, 'assistant', 'a1', 102)].map((m) => ({ ...m, _state_db_generation: 'old' }))
    const state = [row(1, 'user', 'u1', 100), row(2, 'tool', 'output', 101), row(3, 'assistant', 'a1', 102), row(4, 'user', 'late CLI', 50)].map((m) => ({ ...m, _state_db_generation: 'new' }))
    expect(contents(mergeSessionMessagesAppendOnly(local, state, { stateDbGeneration: 'old' }))).toEqual(['u1', 'output', 'a1', 'late CLI'])
  })
})

describe('row identity text (TAL-1688)', () => {
  it.each<[string, number]>([
    ['  leading and trailing  ', 500],
    ['tabs\t\nand\u00a0unicode\u2003spaces\ufeffhere', 500],
    ['abc  def', 4],
    ['abc   ', 4],
    ['abc def', 3],
    ['abcdefgh ij', 3],
    ['   ', 500],
    ['a'.repeat(600), 500],
    ['a  b\n c', Infinity],
  ])('collapses %j to %d characters like splitting the whole text', (text, limit) => {
    const collapsed = text.split(/\s+/).join(' ').trim().slice(0, limit)
    expect(messageIdentity({ role: 'assistant', content: text }, limit)).toBe(JSON.stringify(['assistant', collapsed, '', '[]']))
  })
})

describe('tool argument content cap', () => {
  it('a long command survives past 120 characters', () => {
    const command = `${'echo start\n'.repeat(30)}echo end`
    expect(command.length).toBeGreaterThan(120)
    const out = truncateToolArgs({ command })
    expect(String(out.command).length).toBeGreaterThan(120)
    expect(String(out.command).endsWith('echo end')).toBe(true)
  })

  it('old_string, new_string, and patch keep their full text', () => {
    const patch = `@@ -1 +1 @@\n${'-x\n+y\n'.repeat(60)}`
    const out = truncateToolArgs({ old_string: 'a'.repeat(300), new_string: 'b'.repeat(300), patch })
    expect(String(out.old_string).length).toBe(300)
    expect(String(out.new_string).length).toBe(300)
    expect(out.patch).toBe(patch)
  })

  it('an incidental argument is cut to 120 characters', () => {
    expect(truncateToolArgs({ label: 'z'.repeat(300) }).label).toBe(`${'z'.repeat(120)}...`)
  })

  it('a command past the cap is bounded to cap + ellipsis', () => {
    const out = truncateToolArgs({ command: 'c'.repeat(9000) })
    expect(String(out.command).endsWith('...')).toBe(true)
    expect(String(out.command)).toHaveLength(4003)
  })
})


describe('model-facing history (Python `_sanitize_messages_for_api`)', () => {
  it('drops display-only rows, orphaned tool traffic and a stale cancelled prompt, keeps API-safe keys', () => {
    const history = sanitizeMessagesForApi([
      { role: 'user', content: 'A', timestamp: 1, _recovered: true },
      { role: 'user', content: 'B', timestamp: 2, attachments: [{ path: '/x' }], api_content: 'B + recall' },
      { role: 'assistant', content: '', reasoning: 'thinking only', timestamp: 3 },
      { role: 'assistant', content: 'partial', _partial: true, timestamp: 4 },
      { role: 'assistant', content: '', _error: true, timestamp: 5 },
      { role: 'tool', content: 'orphan', tool_call_id: 'nope', timestamp: 6 },
      { role: 'assistant', content: 'calls', tool_calls: [{ id: 't1', function: { name: 'f' } }, { id: 't2', function: { name: 'g' } }], timestamp: 7 },
      { role: 'tool', content: 'ok', tool_call_id: 't1', timestamp: 8 },
      { role: 'assistant', content: 'one [OUT-OF-BAND USER MESSAGE - note]\nsecret[/OUT-OF-BAND USER MESSAGE] two', timestamp: 9 },
      { role: 'user', content: 'C', timestamp: 10, _recovered: true },
      { role: 'assistant', content: 'after C', timestamp: 11 },
    ])
    expect(history.map((m) => [m.role, m.content])).toEqual([
      ['user', 'B'], ['assistant', 'partial'], ['assistant', 'calls'], ['tool', 'ok'], ['assistant', 'one  two'], ['user', 'C'], ['assistant', 'after C'],
    ])
    // The recovered prompt A had no assistant on both sides (stale), C separates two assistant turns and stays (marker gone).
    expect(history.every((m) => !('_recovered' in m) && !('attachments' in m) && !('timestamp' in m) && !('api_content' in m))).toBe(true)
    expect((history[2]?.tool_calls as { id: string }[]).map((t) => t.id)).toEqual(['t1'])
  })

  it('turn history keeps the reasoning carriers the Agent replays on assistant rows; other projections strip them (TAL-927)', () => {
    const issued = { reasoning_details: [{ type: 'reasoning.encrypted', data: 'sig' }], codex_reasoning_items: [{ type: 'reasoning', encrypted_content: 'enc' }], codex_message_items: [{ type: 'message', id: 'msg_1' }] }
    const carriers = { reasoning: 'r', finish_reason: 'stop', ...issued }
    const rows = [{ role: 'user', content: 'hi', timestamp: 10, ...carriers }, { role: 'assistant', content: 'yo', reasoning_content: 'rc', timestamp: 11, ...carriers }]
    const [user, assistant] = sanitizeMessagesForApi(rows, { preserveApiContent: true, issuedReasoningSince: 11 })
    expect(assistant).toEqual({ role: 'assistant', content: 'yo', reasoning_content: 'rc', timestamp: 11, ...carriers })
    expect(user).toEqual({ role: 'user', content: 'hi', timestamp: 10 })
    // Provider-issued carriers from before the turn provider took over, or of unknown provenance, stay home.
    for (const since of [12, null]) expect(sanitizeMessagesForApi(rows, { preserveApiContent: true, issuedReasoningSince: since })[1]).toEqual({ role: 'assistant', content: 'yo', reasoning_content: 'rc', timestamp: 11, reasoning: 'r', finish_reason: 'stop' })
    expect(sanitizeMessagesForApi(rows)).toEqual([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo', reasoning_content: 'rc' }])
  })
})

describe('the running turn in a session detail (TAL-368)', () => {
  const running = { turnId: 'run1', activeTurnToken: 'run1:100', ownUids: new Set(['u-prompt', 'u-partial']), startId: 2 }

  it('keeps a checkpointed prompt and the server\'s steer rows, and drops the rest of the turn', () => {
    const turn = { ...running, localCount: 4 }
    const rows = [
      { role: 'user', content: 'earlier' }, { role: 'assistant', content: 'earlier reply' },
      { role: 'user', content: 'prompt', _turn_id: 'run1', _active_turn_token: 'run1:100' },
      { role: 'user', content: 'steer', _turn_id: 'run1', _steer: { steer_id: 's1' } },
      { role: 'user', content: 'prompt', _state_db_row_id: 3, _state_db_message_uid: 'u-prompt' }, { role: 'assistant', content: 'partial', _state_db_row_id: 4, _state_db_message_uid: 'u-partial' },
    ]
    expect(withoutRunningTurnOutput(rows, turn).map((m) => m.content)).toEqual(['earlier', 'earlier reply', 'prompt', 'steer'])
    // Deferred save: no checkpointed prompt, so the turn starts at its first state.db row past the sidecar.
    const deferred = [rows[0]!, rows[1]!, rows[4]!, rows[5]!]
    expect(withoutRunningTurnOutput(deferred, { ...turn, localCount: 2 }).map((m) => m.content)).toEqual(['earlier', 'earlier reply', 'prompt'])
    // Nothing of the turn persisted yet: the transcript is unchanged.
    expect(withoutRunningTurnOutput([rows[0]!, rows[1]!], { ...turn, localCount: 2 })).toHaveLength(2)
  })

  it('takes a compaction summary inserted after the turn began for its output, and an earlier one for history (TAL-3604)', () => {
    const summary = (id: number) => ({ role: 'user', content: 'summary', _context_compression_marker: true, _state_db_row_id: id })
    expect(withoutRunningTurnOutput([summary(2), summary(3)], { ...running, localCount: 0 })).toEqual([summary(2)])
  })

  it('places rows from before the turn ahead of its checkpointed prompt and later ones after it (TAL-3604)', () => {
    const at = (id: number, content: string) => ({ role: 'user', content, _state_db_row_id: id, _state_db_message_uid: `u-${String(id)}` })
    const rows = [at(1, 'earlier'), { role: 'user', content: 'prompt', _active_turn_token: 'run1:100' }, at(2, 'late CLI'), at(4, 'CLI meanwhile')]
    expect(withRunningTurnPlaced(rows, { ...running, localCount: 2 }).map((m) => m.content)).toEqual(['earlier', 'late CLI', 'prompt', 'CLI meanwhile'])
  })

  it('projects an attachment-only prompt ahead of the turn\'s first Agent row', () => {
    const turn = { ...running, localCount: 2, prompt: { role: 'user', content: '', attachments: [{ name: 'a.png' }] } }
    const rows = [{ role: 'user', content: 'earlier', timestamp: 1 }, { role: 'assistant', content: 'reply', timestamp: 2 }]
    expect(withPendingUserTurn(rows, turn).at(-1)).toMatchObject({ role: 'user', content: '', attachments: [{ name: 'a.png' }] })
    // An Agent row of the turn already past the sidecar: the prompt opens the turn ahead of it.
    const withOutput = [...rows, { role: 'assistant', content: 'partial', _state_db_row_id: 4, _state_db_message_uid: 'u-partial' }]
    expect(withPendingUserTurn(withOutput, turn).map((m) => m.content)).toEqual(['earlier', 'reply', '', 'partial'])
  })
})
