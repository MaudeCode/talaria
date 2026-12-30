import sceneCases from './__fixtures__/activity-scene-boundaries.json'
import canonicalScene from './__fixtures__/activity-scene.json'
import { describe, expect, it } from 'vitest'
import { SessionSchema } from '@maudecode/talaria-web-contracts'
import { projectMessages } from './useTranscript'

/** The shape the Python server persists: integer message ids, OpenAI-style tool calls, JSON tool results. */
const persisted = {
  session_id: '8950a2bb404c',
  title: 'Real shape',
  is_streaming: false,
  read_only: false,
  can_branch: true,
  can_pin: true,
  can_archive: true,
  can_delete: true,
  can_duplicate: true, can_share: true,
  source_kind: 'webui',
  is_messaging_session: false,
  sort_ts: 0,
  messages: [
    { role: 'user', content: 'list the theme dir', timestamp: 1787791500, message_id: '7' },
    { role: 'assistant', content: 'Sure.', reasoning: 'Run ls.', finish_reason: 'tool_calls', message_id: '8',
      tool_calls: [{ id: 'call_a', call_id: 'call_a', response_item_id: 'fc_a', type: 'function', function: { name: 'terminal', arguments: '{"command":"ls src/theme"}' } }] },
    { role: 'tool', name: 'terminal', tool_name: 'terminal', content: '{"output": "boot.ts\\ncomponents"}', tool_call_id: 'call_a', timestamp: 1787791524.7, _db_persisted: true, message_id: '9', _display: 'in_scene' as const },
    { role: 'assistant', content: 'Done.', message_id: '10', _turnDuration: 3.2 },
  ],
}

// TAL-233: presentation grouping retains the raw index used by branch/edit actions.
describe('assistant turn projection', () => {
  it('groups a multi-step turn once while preserving the final raw message index', async () => {
    const { groupAssistantTurns } = await import('./turnActivity')
    const messages = [...persisted.messages.slice(0, 3),
      { role: 'assistant', message_id: '11', content: 'Checking another file.', tool_calls: [{ id: 'call_b', name: 'read_file', args: { path: 'b' } }] },
      { role: 'tool', message_id: '12', tool_call_id: 'call_b', content: 'b contents', _display: 'in_scene' as const },
      persisted.messages[3]!,
      { role: 'user', message_id: '13', content: 'Again' },
      { role: 'assistant', message_id: '14', content: 'Done again.' },
    ]
    const rows = groupAssistantTurns(projectMessages(SessionSchema.parse({ ...persisted, messages }).messages!, 120))
    expect(rows.map((r) => r.message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(rows[1]!.index).toBe(125)
    expect(groupAssistantTurns(projectMessages(messages.slice(1), 121))[0]!.index).toBe(125)
  })

  it('groups consecutive assistant rows by the server turn id alone', async () => {
    const { groupAssistantTurns } = await import('./turnActivity')
    const grouped = groupAssistantTurns(projectMessages([
      { role: 'assistant', message_id: 'a', content: 'First', _turn_id: 'one', tool_calls: [{ id: 'x' }] },
      // A completed reply no longer ends the turn; only the server's turn id does.
      { role: 'assistant', message_id: 'b', content: 'Second', _turn_id: 'two', finish_reason: 'stop' },
      { role: 'assistant', message_id: 'c', content: 'Third', _turn_id: 'two', finish_reason: 'stop' },
      { role: 'assistant', message_id: 'd', content: 'Fourth', _turn_id: 'three', _error: true },
    ]))
    expect(grouped.map((row) => row.turnKey)).toEqual(['one', 'two', 'three'])
    expect(grouped[1]!.assistantRows?.map((row) => row.message.message_id)).toEqual(['b', 'c'])
  })

  it('renders exactly the rows the server marks `row` (TAL-600)', () => {
    const rows = projectMessages([
      { role: 'user', message_id: '1', content: 'Plan the release', _display: 'row' },
      { role: 'user', message_id: '2', content: 'Use staging', _steer: { steer_id: 's1' }, _display: 'in_scene' },
      { role: 'tool', message_id: '3', content: 'ok', tool_call_id: 'c1', _display: 'in_scene' },
      // The server decides, whatever the row holds: a reply with text it hid stays hidden, an empty one it shows renders.
      { role: 'assistant', message_id: '4', content: 'Silent reply', _display: 'hidden' },
      { role: 'assistant', message_id: '5', content: '', _display: 'row' },
    ])
    expect(rows.map((row) => row.message.message_id)).toEqual(['1', '5'])
  })

  it('shows a marker card only where the server stamped one (TAL-305)', async () => {
    const { groupAssistantTurns } = await import('./turnActivity')
    const rows = groupAssistantTurns(projectMessages(SessionSchema.parse({ ...persisted, messages: [
      { role: 'user', message_id: '1', content: '[CONTEXT COMPACTION] summary', _turn_id: 'legacy:start', _marker_kind: 'context_compaction' },
      { role: 'user', message_id: '2', content: '[Your active task list was preserved across context compression]', _turn_id: 'legacy:start', _marker_kind: 'preserved_task_list', _marker_body: '' },
      // The client reads the stamp, never the text: an unstamped row stays the message it is.
      { role: 'user', message_id: '3', content: '[CONTEXT COMPACTION] typed by hand', _turn_id: 'legacy:2' },
    ] }).messages!))
    expect(rows.map((row) => [row.message.message_id, row.message._marker_kind ?? null])).toEqual([['1', 'context_compaction'], ['2', 'preserved_task_list'], ['3', null]])
  })

  it('uses recovered scene order and stable tool ids without duplicating its final answer', async () => {
    const { groupAssistantTurns, persistedActivity } = await import('./turnActivity')
    const rows = groupAssistantTurns(projectMessages([{ role: 'assistant', message_id: '4', content: 'Answer', _anchor_stream_id: 'run', _anchor_activity_scene: {
      version: 'activity_scene_v1', activity_rows: [
        // Server-normalized: the replayed `a` row already folded into its first position (anchor.test.ts).
        { row_id: 'p', order_index: 0, role: 'prose', text: 'Progress' },
        { row_id: 'tool:a', order_index: 1, role: 'tool', tool: { id: 'a', name: 'read_file', preview: 'contents', result: 'contents', result_view: { text: 'contents' }, done: true, is_error: false, duration: null, cost_usd: null } },
        { row_id: 'tool:b', order_index: 2, role: 'tool', tool: { id: 'b', name: 'read_file', preview: null, done: true, is_error: false, duration: null, cost_usd: null } },
      ], final_answer: 'Answer', terminal_state: 'completed', expanded_by_default: false,
    } }]))
    const activity = persistedActivity(rows[0]!)
    expect(activity.items.map((item) => item.key)).toEqual(['p', 'tool:a', 'tool:b'])
    expect(activity.items[1]).toMatchObject({ kind: 'tool', call: { done: true, resultView: { text: 'contents' } } })
    expect(activity.finalAnswer).toBe('Answer')
  })
})


describe('persisted terminal outcomes', () => {
  // The server classifies the outcome (anchor.test.ts buildTurnScene); the client renders the fields it sends.
  it.each(['cancelled', 'interrupted', 'error'])('renders the server outcome %s with its partial work', async (state) => {
    const { groupAssistantTurns, persistedActivity } = await import('./turnActivity')
    const grouped = groupAssistantTurns(projectMessages([
      { role: 'user', message_id: '1', content: 'Inspect', _turn_id: 't' },
      { role: 'assistant', message_id: '2', content: 'Partial output', _partial: true, tool_calls: [{ id: 'a', name: 'read_file' }], _turn_id: 't' },
      { role: 'assistant', message_id: '3', content: 'Terminal explanation', _error: true, _turn_id: 't', _anchor_activity_scene: {
        version: 'activity_scene_v1', final_answer: 'Terminal explanation', terminal_state: state, expanded_by_default: state === 'error', activity_rows: [
          { row_id: '2:prose', order_index: 0, role: 'prose', text: 'Partial output' },
          { row_id: 'tool:a', order_index: 1, role: 'tool', tool: { id: 'a', name: 'read_file', preview: null, done: true, is_error: false, duration: null, cost_usd: null } },
        ] } },
    ]))
    expect(grouped).toHaveLength(2)
    const activity = persistedActivity(grouped[1]!)
    expect(activity).toMatchObject({ status: state, expandedByDefault: state === 'error', finalAnswer: 'Terminal explanation' })
    expect(activity.items.map((item) => item.kind)).toEqual(['text', 'tool'])
  })
})


// App's testSessionDecodesActivitySceneInOrder payload as the server sends it (normalized rows); only the required Web title is added.
describe('canonical cross-client activity scene', () => {
  it('orders the unsorted persisted rows before separating the final answer', async () => {
    const { groupAssistantTurns, persistedActivity } = await import('./turnActivity')
    const session = SessionSchema.parse(canonicalScene.session)
    const row = groupAssistantTurns(projectMessages(session.messages ?? []))[0]!
    const activity = persistedActivity(row)
    expect(activity.items.map((item) => item.key)).toEqual(['prose-1', 'thinking-1', 'tool:call-1'])
    expect(activity.finalAnswer).toBe('After tool.')
  })

  it('decodes the nested thinking text and titles', async () => {
    const { sceneItems } = await import('./turnActivity')
    const items = sceneItems(canonicalScene.session.messages[0]!._anchor_activity_scene.activity_rows)
    expect(items.find((item) => item.kind === 'reasoning')).toMatchObject({ text: 'I should inspect now.', titles: ['Planning implementation'] })
  })
})


// APIClientSessionDetailActivitySceneTests.swift scene messages as the server sends them (normalized rows).
describe('canonical scene boundaries', () => {
  it.each([
    { name: 'explicitFinal', kinds: ['tool'], final: 'Done.' },
    { name: 'steering', kinds: ['text', 'tool', 'steering', 'tool'], final: 'Done.' },
    { name: 'activeSteering', kinds: ['text', 'steering'], final: '' },
    { name: 'flattenedContent', kinds: ['text', 'tool'], final: 'Finished.' },
    { name: 'malformedRows', kinds: ['reasoning', 'tool'], final: 'Finished.' },
    { name: 'emptyRows', kinds: ['tool'], final: 'Done.' },
  ])('preserves $name', async ({ name, kinds, final }) => {
    const { persistedActivity } = await import('./turnActivity')
    const session = SessionSchema.parse({ session_id: 'fixture', title: 'Scene', is_streaming: false, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_duplicate: true, can_share: true, source_kind: 'webui', is_messaging_session: false, sort_ts: 0, messages: [sceneCases[name as keyof typeof sceneCases]] })
    const activity = persistedActivity(projectMessages(session.messages ?? [])[0]!)
    expect(activity.items.map((item) => item.kind)).toEqual(kinds)
    expect(activity.finalAnswer).toBe(final)
    if (!final) expect(activity.status).not.toBe('completed')
  })

  it('drops a row it cannot read and keeps the rest of the scene', async () => {
    const { persistedActivity } = await import('./turnActivity')
    const activity = persistedActivity(projectMessages([{ role: 'assistant', message_id: '1', content: 'Done.', _anchor_activity_scene: {
      version: 'activity_scene_v1', final_answer: 'Done.', terminal_state: 'completed', activity_rows: [
        { row_id: 'prose', order_index: 0, role: 'prose', text: 'Looking.' },
        'not a row',
        { row_id: 'future', order_index: 1, role: 'widget' },
        { row_id: 'tool:a', order_index: 2, role: 'tool', tool: { id: 'a', name: 'read_file', preview: null, done: true, is_error: false, duration: null, cost_usd: null } },
      ] as never } }])[0]!)
    expect(activity.items.map((item) => item.key)).toEqual(['prose', 'tool:a'])
    expect(activity.finalAnswer).toBe('Done.')
  })
})
