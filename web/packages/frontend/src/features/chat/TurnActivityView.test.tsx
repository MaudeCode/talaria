import { memo } from 'react'
import sceneCases from './__fixtures__/activity-scene-boundaries.json'
import canonicalScene from './__fixtures__/activity-scene.json'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Transcript } from './Transcript'
import { TurnActivityView } from './TurnActivityView'
import { useDisclosure, WorklogDisclosureProvider } from './blocks/Worklog'
import { groupAssistantTurns, liveActivity, persistedActivity, type TurnActivity } from './turnActivity'
import { projectMessages } from './useTranscript'
import { initialStreamState, streamReducer, type LiveTurn } from '../../stream/reducer'
import type { Message, Session } from '@maudecode/talaria-web-contracts'
import type { ChatEvent } from '@maudecode/talaria-web-contracts'
import { MessageSchema } from '@maudecode/talaria-web-contracts'
import { stubAnimate } from '../../test/animate'
import { testQueryClient } from '../../test/fixtures'
import { toolText } from '../../i18n/toolText'
import { QueryClientProvider } from '@tanstack/react-query'
import { fetchAnchorScene } from '../../api/endpoints'

vi.mock('../../api/endpoints', async (importOriginal) => ({ ...await importOriginal<typeof import('../../api/endpoints')>(), fetchAnchorScene: vi.fn() }))

afterEach(() => { cleanup(); localStorage.clear() })

function liveRun() {
  let state = streamReducer(initialStreamState, { type: 'start', sessionId: 's', streamId: 'run', turnId: 'turn', userMessageId: 'u', userText: 'Inspect', now: 0 })
  let seq = 0
  return {
    emit(event: ChatEvent) { state = streamReducer(state, { type: 'event', sessionId: 's', streamId: 'run', event, lastEventId: `run:${++seq}`, now: seq }); return state.turns.s! },
    get turn() { return state.turns.s! },
  }
}

function View({ activity, mode = 'compact_worklog', scope = 'profile/s', eventTimestamps, fadeText }: { activity: TurnActivity; mode?: 'compact_worklog' | 'transparent_stream' | 'hide_all_activity'; scope?: string; eventTimestamps?: boolean; fadeText?: boolean }) {
  return <WorklogDisclosureProvider key={scope} scope={scope} eventTimestamps={eventTimestamps} fadeText={fadeText}><TurnActivityView activity={activity} mode={mode} /></WorklogDisclosureProvider>
}

/** Live frames as the server ships them: its kind and redacted target ride along with the args, in its activity group (TAL-2481). */
function tool(id: string, group = 'group:0') { return { event: 'tool', data: { id, name: 'read_file', kind: 'read', target: `${id}.txt`, args: { path: `${id}.txt` }, group_id: group } } as const }
/** A settled turn as the server ships it: its scene decides the answer, the outcome and what folds. */
function settled(scene: Record<string, unknown>): TurnActivity {
  const message = { role: 'assistant', id: 'settled', content: '', _turn_id: 'turn', _anchor_activity_scene: { version: 'activity_scene_v1', terminal_state: 'completed', final_answer: '', ...scene } } as Message
  return persistedActivity(groupAssistantTurns(projectMessages([message]))[0]!)
}
const proseRow = (id: string, text: string) => ({ row_id: id, role: 'prose', text })
const toolRow = (id: string, group = 'group:0') => ({ row_id: `tool:${id}`, role: 'tool', group_id: group, tool: { id, name: 'read_file', kind: 'read', target: `${id}.txt`, preview: null, result: `Contents of ${id}`, done: true, is_error: false, duration: null, cost_usd: null } })
type SceneRows = NonNullable<Message['_anchor_activity_scene']>['activity_rows']
/** The turn's parts in document order: prose bodies, tool rows and steers (a steer's own body is part of the steer). */
const partKinds = (root: HTMLElement) => [...root.querySelectorAll('.msg-body:not([data-activity-steering] *), [data-tool-id], [data-activity-steering]')]
  .map((node) => node.hasAttribute('data-activity-steering') ? 'steering' : node.hasAttribute('data-tool-id') ? 'tool' : 'prose')
const rows = (...list: Record<string, unknown>[]): SceneRows => list.map((row, order_index) => ({ ...row, order_index })) as SceneRows
function completed(id: string, group = 'group:0') { return { event: 'tool_complete', data: { id, name: 'read_file', kind: 'read', target: `${id}.txt`, result: `Contents of ${id}`, group_id: group } } as const }

describe('turn worklog presentation', () => {
  it.each(['compact_worklog', 'transparent_stream'] as const)('keeps the selected JSON tree when fade changes and the first tool takes the tail (%s)', async (mode) => {
    // The client preloads this chunk before mounting chat; keep lazy asset loading outside this lifecycle assertion.
    await import('./render/MarkdownRenderer')
    const run = liveRun()
    run.emit({ event: 'token', data: { text: '```json\n{"nested":{"deep":{"leaf":1}}}\n```\n\nFollowing prose' } })
    const present = (fadeText: boolean) => <View activity={liveActivity(run.turn)} mode={mode} fadeText={fadeText} />
    const view = render(present(true))
    fireEvent.click(await screen.findByRole('button', { name: 'Tree' }))
    const tree = view.container.querySelector('[data-json-tree]')!
    const deep = [...tree.querySelectorAll('details')].find((node) => node.querySelector('summary')?.textContent.includes('"deep"'))!
    fireEvent.click(deep.querySelector('summary')!)
    expect(deep).toHaveAttribute('open')
    view.rerender(present(false))
    expect(view.container.querySelector('[data-json-tree]')).toBe(tree)
    expect(deep).toHaveAttribute('open')
    view.rerender(present(true))
    run.emit(tool('after'))
    view.rerender(present(true))
    expect(view.container.querySelector('[data-json-tree]')).toBe(tree)
    expect(deep).toHaveAttribute('open')
  })

  it('keeps a call whose card the user must see out of a folded run, live and settled (TAL-1968)', () => {
    const run = liveRun()
    run.emit(tool('a'))
    run.emit({ event: 'tool', data: { id: 's', name: 'show', kind: 'unknown', target: '', args: { kind: 'table' }, shows_card: true } })
    run.emit(tool('b')); run.emit(tool('c'))
    const view = render(<View activity={liveActivity(run.turn)} />)
    const shown = () => view.container.querySelector('[data-tool-id="s"]')
    expect(shown()).toBeVisible()
    expect(shown()?.closest('[data-activity-sequence-group]')).toBeNull()
    expect(view.container.querySelectorAll('[data-activity-sequence-group]')).toHaveLength(1)
    cleanup()
    const card = { row_id: 'tool:s', role: 'tool', tool: { id: 's', name: 'show', kind: 'unknown', target: '', preview: null, done: true, is_error: false, duration: null, cost_usd: null, shows_card: true } }
    const settledView = render(<View activity={settled({ expanded_by_default: true, activity_rows: rows(toolRow('a'), toolRow('b'), card, toolRow('c'), toolRow('d')) })} />)
    expect(settledView.container.querySelector('[data-tool-id="s"]')?.closest('[data-activity-sequence-group]')).toBeNull()
    expect(settledView.container.querySelectorAll('[data-activity-sequence-group]')).toHaveLength(2)
  })

  it('shows an answered question and its answer in a settled turn without opening anything (TAL-2027)', () => {
    const { row } = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/answered-question.json'), 'utf8')) as { row: Record<string, unknown> }
    const view = render(<View activity={settled({ expanded_by_default: true, activity_rows: rows(toolRow('a'), row, toolRow('b', 'group:2')) })} />)
    const card = view.container.querySelector('[data-tool-id="ask"]')!
    expect(card.closest('[data-activity-sequence-group]')).toBeNull()
    expect(card.querySelector('.tool-card-header')).toHaveAttribute('aria-expanded', 'false')
    for (const text of ['Which branch should I deploy?', 'release', 'Run the migrations first?', 'No answer', 'The clarification timed out.']) expect(screen.getByText(text)).toBeVisible()
    fireEvent.click(card.querySelector('.tool-card-header')!)
    expect(screen.getAllByText('Run the migrations first?'), 'The open row does not repeat the rows').toHaveLength(1)
  })

  it('leaves out the calls the server hides, live and settled, and shows a lookup whose completion failed (TAL-2331)', () => {
    const lookup = (id: string) => ({ event: 'tool', data: { id, name: 'tool_describe', kind: 'read', target: 'session_list', args: {}, hidden: true } }) as const
    const run = liveRun()
    run.emit(lookup('h')); run.emit(tool('a')); run.emit(lookup('f'))
    run.emit({ event: 'tool_complete', data: { id: 'f', name: 'tool_describe', kind: 'read', target: 'session_list', is_error: true } })
    const view = render(<View activity={liveActivity(run.turn)} />)
    expect(view.container.querySelector('[data-tool-id="h"]')).toBeNull()
    expect(view.container.querySelector('[data-tool-id="f"]')).not.toBeNull()
    cleanup()
    const hiddenRow = { row_id: 'tool:h', role: 'tool', tool: { id: 'h', name: 'tool_search', kind: 'search', target: 'x', preview: null, done: true, is_error: false, duration: null, cost_usd: null, hidden: true } }
    const settledView = render(<View activity={settled({ expanded_by_default: true, activity_rows: rows(hiddenRow, toolRow('a')) })} />)
    expect(settledView.container.querySelector('[data-tool-id="h"]')).toBeNull()
    expect(settledView.container.querySelector('[data-tool-id="a"]')).not.toBeNull()
    cleanup()
    const onlyHidden = render(<View activity={settled({ activity_rows: rows(hiddenRow) })} />)
    expect(onlyHidden.container.querySelector('[data-tool-worklog-group]')).toBeNull()
  })

  it('clears retained reasoning titles and content when the server display choice hides reasoning (TAL-996)', () => {
    const run = liveRun()
    run.emit(tool('a'))
    run.emit({ event: 'reasoning', data: { text: 'Private retained reasoning', titles: ['Private retained title'] } })
    const content = (showReasoning: boolean) => <WorklogDisclosureProvider scope="visibility" showReasoning={showReasoning}><TurnActivityView activity={liveActivity(run.turn)} mode="compact_worklog" /></WorklogDisclosureProvider>
    const view = render(content(true))
    expect(screen.getAllByText('Private retained title').length).toBeGreaterThan(0)
    view.rerender(content(false))
    expect(screen.queryAllByText('Private retained title')).toHaveLength(0)
    expect(screen.queryByText('Private retained reasoning')).not.toBeInTheDocument()
    expect(view.container.querySelector('.thinking-card')).toBeNull()
    expect(view.container.querySelector('[data-tool-id="a"]')).not.toBeNull()
  })

  it('keeps settled disclosure consumers still while sibling content streams', () => {
    const rendered = vi.fn()
    const Choice = memo(function Choice() {
      const [open, toggle] = useDisclosure('settled-turn', false)
      rendered(open)
      return <button onClick={toggle}>{open ? 'Collapse settled turn' : 'Expand settled turn'}</button>
    })
    const content = (token: number) => <WorklogDisclosureProvider scope="profile/s"><Choice /><span>{'word '.repeat(token)}</span></WorklogDisclosureProvider>
    const view = render(content(0))
    for (let token = 1; token <= 10; token++) view.rerender(content(token))
    expect(rendered).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Expand settled turn' }))
    expect(screen.getByRole('button', { name: 'Collapse settled turn' })).toBeInTheDocument()
    expect(rendered).toHaveBeenLastCalledWith(true)
  })

  it('labels a tool from the server kind and target, never from its name or args', () => {
    const run = liveRun()
    run.emit({ event: 'tool', data: { id: 'x', name: 'merge_pull_request', kind: 'shell', target: 'git status', args: { command: 'rm -rf /', path: 'secret.txt' } } })
    run.emit({ event: 'tool', data: { id: 'y', name: 'read_file', args: { path: 'a.txt' } } })
    const view = render(<View activity={liveActivity(run.turn)} />)
    const x = view.container.querySelector('[data-tool-id="x"]')!
    expect(x).toHaveAttribute('data-tool-kind', 'shell')
    expect(x.querySelector('.tool-card-name')).toHaveTextContent('Running git status')
    // An older server sends neither field: the card is an unknown tool with no target, not a client guess.
    const y = view.container.querySelector('[data-tool-id="y"]')!
    expect(y).toHaveAttribute('data-tool-kind', 'unknown')
    expect(y.querySelector('.tool-card-name')).not.toHaveTextContent('a.txt')
  })

  it('marks a Talaria tool with the brandmark and names it by the tool (TAL-2317)', () => {
    const run = liveRun()
    run.emit({ event: 'tool', data: { id: 't', name: 'profile_list', kind: 'talaria', target: 'profile_list', args: {} } })
    const view = render(<View activity={liveActivity(run.turn)} />)
    const row = () => view.container.querySelector('[data-tool-id="t"]')!
    expect(row()).toHaveAttribute('data-tool-kind', 'talaria')
    expect(row().querySelector('.tool-card-icon [data-tool-brandmark]')).toHaveClass('text-muted')
    expect(row().querySelector('.tool-card-icon svg')).toBeNull()
    expect(row().querySelector('.tool-card-name')).toHaveTextContent('Using profile_list')
    run.emit({ event: 'tool_complete', data: { id: 't', name: 'profile_list', kind: 'talaria', target: 'profile_list', result: '[]' } })
    view.rerender(<View activity={liveActivity(run.turn)} />)
    expect(row().querySelector('.tool-card-name')).toHaveTextContent('Used profile_list')
    expect(toolText('en').worklogSummary('talaria', 'done', 1)).toBe('Used a Talaria tool')
    expect(toolText('en').worklogSummary('talaria', 'done', 2)).toBe('Used Talaria tools')
    expect(toolText('en').worklogSummary('talaria', 'running', 2)).toBe('Using Talaria tools')
  })

  it('shows live work inline without a turn-level disclosure and preserves settled choices through remount', () => {
    // A stored collapse for this turn must not hide live work.
    localStorage.setItem('hermes-worklog:v1:profile/s', JSON.stringify({ [JSON.stringify(['user:u', 'turn'])]: false }))
    const run = liveRun()
    run.emit({ event: 'reasoning', data: { text: 'Planning' } })
    run.emit({ event: 'token', data: { text: 'Reading a.' } })
    run.emit(tool('a'))
    run.emit(completed('a'))
    run.emit({ event: 'token', data: { text: 'Final answer' } })
    const view = render(<View activity={liveActivity(run.turn)} />)
    expect(view.container.querySelector('.tool-worklog-summary')).toBeNull()
    expect(view.container.querySelector('.live-run-status')).toBeNull()
    expect(view.container.querySelector('[data-tool-id="a"]')).toBeVisible()
    expect(view.container.querySelectorAll('[data-activity-sequence-group]')).toHaveLength(0)
    run.emit({ event: 'done', data: {} })
    // Without the server's scene a finished turn stays as it streamed: the client never folds it.
    view.rerender(<View activity={liveActivity(run.turn)} />)
    expect(view.container.querySelector('.tool-worklog-summary')).toBeNull()
    expect(view.container.querySelector('[data-tool-id="a"]')).toBeVisible()
    // The server's scene folds it.
    const scene = settled({ final_answer: 'Final answer', activity_rows: rows({ row_id: 'r', role: 'reasoning', text: 'Planning' }, proseRow('p', 'Reading a.'), toolRow('a')) })
    view.rerender(<View activity={scene} />)
    const summary = view.container.querySelector('.tool-worklog-summary')!
    expect(summary).toHaveAttribute('aria-expanded', 'false')
    expect(summary.textContent).toContain('Worked')
    fireEvent.click(summary)
    expect(summary).toHaveAttribute('aria-expanded', 'true')
    expect(view.container.querySelector('[data-final-answer]')?.closest('.activity-body')).toBeNull()
    view.unmount()
    const remount = render(<View activity={scene} />)
    expect(remount.container.querySelector('.tool-worklog-summary')).toHaveAttribute('aria-expanded', 'true')
    remount.rerender(<View scope="other/s" activity={scene} />)
    expect(remount.container.querySelector('.tool-worklog-summary')).toHaveAttribute('aria-expanded', 'false')
  })

  it('hides inline thinking and tool-call XML in live tokens, and renders a settled turn\'s fields as shipped (TAL-302)', async () => {
    const run = liveRun()
    run.emit({ event: 'token', data: { text: '<think>Still planning' } })
    let view = render(<View activity={liveActivity(run.turn)} />)
    expect(view.container.querySelector('.msg-body')).toBeNull()
    expect(view.container.textContent).not.toContain('<think>')
    run.emit({ event: 'token', data: { text: '</think>Answer <function_calls><invoke' } })
    view.rerender(<View activity={liveActivity(run.turn)} />)
    await waitFor(() => { expect(view.container.querySelector('.msg-body')).toHaveTextContent(/^Answer$/) }, { timeout: 5000 })
    view.unmount()
    // A settled answer that talks about these tags keeps them: the server already split the row.
    view = render(<View activity={settled({ final_answer: 'Use `<think>` and `<function_calls>` tags.', activity_rows: rows({ row_id: 'r', role: 'reasoning', text: 'About <tool_call> tags' }) })} />)
    // The raw text shows until the lazy renderer arrives (TAL-1693).
    await waitFor(() => { expect(view.container.querySelector('[data-final-answer]')).toHaveTextContent('Use <think> and <function_calls> tags.') }, { timeout: 5000 })
    fireEvent.click(view.container.querySelector('.tool-worklog-summary')!)
    fireEvent.click(view.container.querySelector('.thinking-card-header')!)
    expect(view.container.querySelector('.thinking-card-body')).toHaveTextContent('About <tool_call> tags')
  })

  it('expands and collapses every tool row in the turn, nested groups included (TAL-615)', () => {
    const view = render(<View activity={settled({ final_answer: 'Done', activity_rows: rows(toolRow('a'), toolRow('b'), proseRow('p', 'Between'), toolRow('c')) })} />)
    fireEvent.click(view.container.querySelector('.tool-worklog-summary')!)
    const headers = () => [...view.container.querySelectorAll('.tool-card-header')].map((header) => header.getAttribute('aria-expanded'))
    const group = () => view.container.querySelector('[data-activity-sequence-group] > button')!
    expect(headers()).toEqual(['false', 'false', 'false'])
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }))
    expect(headers()).toEqual(['true', 'true', 'true'])
    expect(group()).toHaveAttribute('aria-expanded', 'true')
    expect(view.container.querySelector('[data-tool-id="a"] .tool-card-detail')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }))
    expect(headers()).toEqual(['false', 'false', 'false'])
    expect(group()).toHaveAttribute('aria-expanded', 'false')
    // The turn's own disclosure stays open: the control only reaches the rows inside it.
    expect(view.container.querySelector('.tool-worklog-summary')).toHaveAttribute('aria-expanded', 'true')
  })

  it('expands every row of a worklog longer than the stored-choice cap (TAL-615)', () => {
    const ids = Array.from({ length: 205 }, (_, i) => `t${i}`)
    const view = render(<View activity={settled({ final_answer: 'Done', activity_rows: rows(...ids.map((id) => toolRow(id))) })} />)
    fireEvent.click(view.container.querySelector('.tool-worklog-summary')!)
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }))
    const headers = () => [...view.container.querySelectorAll('.tool-card-header')].map((header) => header.getAttribute('aria-expanded'))
    expect(headers().filter((expanded) => expanded !== 'true')).toEqual([])
    // A row chosen after the bulk action keeps that choice.
    fireEvent.click(view.container.querySelector('[data-tool-id="t0"] .tool-card-header')!)
    expect(view.container.querySelector('[data-tool-id="t0"] .tool-card-header')).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }))
    expect(headers().filter((expanded) => expanded !== 'false')).toEqual([])
  })

  it('groups consecutive live reasoning and tools until prose while leaving a singleton inline', () => {
    const run = liveRun()
    run.emit({ event: 'token', data: { text: 'Before tools' } })
    run.emit(tool('a'))
    run.emit({ event: 'token', data: { text: 'Between batches' } })
    run.emit({ event: 'reasoning', data: { text: 'Planning the second batch', group_id: 'group:1' } })
    run.emit(tool('b', 'group:1')); run.emit(tool('c', 'group:1'))
    const view = render(<View activity={liveActivity(run.turn)} />)
    const group = view.container.querySelector('[data-activity-sequence-group]')!
    expect(view.container.querySelectorAll('[data-activity-sequence-group]')).toHaveLength(1)
    expect(group).toHaveAttribute('data-live-activity-current', '1')
    expect(group.querySelector(':scope > button')).toHaveAttribute('aria-expanded', 'false')
    expect(group.querySelector(':scope > button')).toHaveTextContent('Reading c.txt')
    expect(group.querySelector('[data-tool-id="b"]')).not.toBeVisible()
    expect(group.querySelector('[data-tool-id="c"]')).not.toBeVisible()
    expect(view.container.querySelector('[data-tool-id="a"]')).toBeVisible()
    expect(view.container.querySelector('[data-tool-id="a"]')?.closest('[data-activity-sequence-group]')).toBeNull()
    run.emit(completed('c', 'group:1'))
    view.rerender(<View activity={liveActivity(run.turn)} />)
    expect(view.container.querySelector('[data-activity-sequence-group] > button')).toHaveTextContent('Read c.txt')
    run.emit({ event: 'token', data: { text: 'Done' } })
    run.emit({ event: 'done', data: {} })
    view.rerender(<View activity={liveActivity(run.turn)} />)
    expect(view.container.querySelectorAll('[data-activity-sequence-group]')).toHaveLength(1)
    expect(view.container.querySelector('[data-activity-sequence-group]')).not.toHaveAttribute('data-live-activity-current')
    expect(view.container.querySelector('[data-activity-sequence-group] > button')).toBeVisible()
    expect(view.container.querySelector('[data-tool-id="a"]')).toBeVisible()
    expect(view.container.textContent).not.toContain('Worked')
    // The server's settled scene retains the same grouping and adds the outer Worklog.
    view.rerender(<View activity={settled({ final_answer: 'Done', activity_rows: rows(proseRow('p1', 'Before tools'), toolRow('a'), proseRow('p2', 'Between batches'), { row_id: 'r', role: 'reasoning', text: 'Planning the second batch', group_id: 'group:1' }, toolRow('b', 'group:1'), toolRow('c', 'group:1')) })} />)
    fireEvent.click(view.container.querySelector('.tool-worklog-summary')!)
    const nested = view.container.querySelector('[data-activity-sequence-group] > button')!
    expect(view.container.querySelectorAll('[data-activity-sequence-group]')).toHaveLength(1)
    expect(nested).toHaveAttribute('aria-expanded', 'false')
    expect(nested.textContent).not.toContain('Worked')
    fireEvent.click(nested)
    fireEvent.click(view.container.querySelector('[data-tool-id="a"] button')!)
    expect(nested).toHaveAttribute('aria-expanded', 'true')
    expect(view.container.querySelector('[data-tool-id="b"] button')).toHaveAttribute('aria-expanded', 'false')
  })

  it('splits and names activity groups as the server sends them, never by counting the calls itself (TAL-2332)', () => {
    const grouped = (row: Record<string, unknown>, group_id: string) => ({ ...row, group_id })
    // The server's record says more than these rows show (its group spans a paged-out row); the header follows the record.
    const view = render(<View activity={settled({
      terminal_state: 'error', expanded_by_default: true,
      activity_rows: rows(grouped(toolRow('a'), 'group:0'), grouped(toolRow('b'), 'group:0'), grouped({ ...toolRow('t'), tool: { ...toolRow('t').tool, name: 'terminal', kind: 'shell' } }, 'group:1'), grouped(toolRow('c'), 'group:1')),
      activity_groups: [
        { group_id: 'group:0', parts: [{ kind: 'talaria', count: 5, failed: 0 }], failed: 0, running: false },
        { group_id: 'group:1', parts: [{ kind: 'read', count: 3, failed: 1 }, { kind: 'web', count: 1, failed: 0 }], failed: 1, running: false },
      ],
      final_phase_activity: { group_id: 'phase:0', parts: [{ kind: 'web', count: 2, failed: 0 }], failed: 0, running: false },
    })} />)
    const headers = [...view.container.querySelectorAll('[data-activity-sequence-group] > button')]
    // Two server groups with no prose between them stay two groups.
    expect(headers.map((header) => header.textContent)).toEqual(['Used Talaria tools', 'Read files, searched the web1✕'])
    expect(view.container.querySelector('.tool-worklog-summary:not([data-activity-sequence-group] *)')).toHaveTextContent('Searched the web')
  })

  it('shows a merged run as one row named for its calls that expands to each call (TAL-2332)', () => {
    const shell = { ...toolRow('d'), tool: { ...toolRow('d').tool, name: 'terminal', kind: 'shell', target: 'ls' } }
    const view = render(<View activity={settled({
      final_answer: 'Done', expanded_by_default: true,
      activity_rows: rows({ ...toolRow('a'), group_id: 'group:0', merged_count: 3 }, { ...toolRow('b'), group_id: 'group:0', merged_into: 'tool:a' }, { ...toolRow('c'), group_id: 'group:0', merged_into: 'tool:a' }, { ...shell, group_id: 'group:0' }),
      activity_groups: [{ group_id: 'group:0', parts: [{ kind: 'read', count: 3, failed: 0 }, { kind: 'shell', count: 1, failed: 0 }], failed: 0, running: false }],
    })} />)
    const group = view.container.querySelector('[data-activity-sequence-group]')!
    fireEvent.click(group.querySelector(':scope > button')!)
    // Inside the group: one merged row for the three reads, then the command.
    const merged = group.querySelector('[data-activity-sequence-group]')
    expect(merged, 'The three reads fold into one merged row inside the group').not.toBeNull()
    const header = merged!.querySelector(':scope > button')!
    expect(header).toHaveTextContent('Read files')
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(view.container.querySelector('[data-tool-id="d"]')).toBeVisible()
    for (const id of ['a', 'b', 'c']) expect(view.container.querySelector(`[data-tool-id="${id}"]`)).not.toBeVisible()
    fireEvent.click(header)
    for (const id of ['a', 'b', 'c']) expect(view.container.querySelector(`[data-tool-id="${id}"]`)).toBeVisible()
  })

  it('groups live frames by the server\'s group and names the group from its latest record (TAL-2332)', () => {
    const run = liveRun()
    const group = (count: number, running: boolean) => ({ group_id: 'group:0', parts: [{ kind: 'read' as const, count, failed: 0 }], failed: 0, running })
    run.emit({ event: 'tool', data: { ...tool('a').data, group_id: 'group:0', group: group(1, true) } })
    run.emit({ event: 'tool_complete', data: { ...completed('a').data, group_id: 'group:0', group: group(1, false) } })
    run.emit({ event: 'tool', data: { ...tool('b').data, group_id: 'group:1', group: { ...group(1, true), group_id: 'group:1' } } })
    run.emit({ event: 'tool_complete', data: { ...completed('b').data, group_id: 'group:1', group: { ...group(1, false), group_id: 'group:1' } } })
    run.emit({ event: 'tool', data: { ...tool('c').data, group_id: 'group:1', group: { group_id: 'group:1', parts: [{ kind: 'read', count: 2, failed: 0 }, { kind: 'web', count: 1, failed: 0 }], failed: 0, running: true } } })
    run.emit({ event: 'token', data: { text: 'Next' } })
    const view = render(<View activity={liveActivity(run.turn)} />)
    // `a` is its own group; `b` and `c` share the server's second group, worded from its latest record.
    expect(view.container.querySelector('[data-tool-id="a"]')?.closest('[data-activity-sequence-group]')).toBeNull()
    expect(view.container.querySelector('[data-activity-sequence-group] > button')).toHaveTextContent('Reading files, searching the web')
  })

  it('folds normal completion, keeps errors readable, and never calls cancellation or no-answer completion Worked', () => {
    const activity = settled({ terminal_state: 'no_response', expanded_by_default: true, activity_rows: rows(toolRow('a')) })
    const view = render(<View activity={activity} />)
    expect(view.container.querySelector('.tool-worklog-summary')).toHaveAttribute('aria-expanded', 'true')
    expect(view.container.textContent).not.toContain('Worked')
    // Settled turns take the outcome and the default disclosure from the server scene.
    view.rerender(<View activity={{ ...activity, status: 'error', expandedByDefault: true }} />)
    expect(view.container.querySelector('.tool-worklog-summary')).toHaveAttribute('aria-expanded', 'true')
    view.rerender(<View activity={{ ...activity, status: 'cancelled', expandedByDefault: false }} />)
    expect(view.container.textContent).not.toContain('Worked')
    view.rerender(<View activity={{ ...activity, status: 'completed', finalAnswer: 'Done', expandedByDefault: false }} />)
    expect(view.container.querySelector('.tool-worklog-summary')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('Done', { exact: true })).toBeVisible()
    // TAL-2149: the server opens every Worklog under worklog_details_expanded_default; a person's own close still wins.
    const openedBySetting = { ...activity, status: 'completed', finalAnswer: 'Done', expandedByDefault: true }
    view.rerender(<View activity={openedBySetting} />)
    expect(view.container.querySelector('.tool-worklog-summary')).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(view.container.querySelector('.tool-worklog-summary')!)
    view.unmount()
    expect(render(<View activity={openedBySetting} />).container.querySelector('.tool-worklog-summary')).toHaveAttribute('aria-expanded', 'false')
  })

  it('shows each activity row\'s time only in transparent mode with event timestamps on (TAL-2149)', () => {
    const at = 1_700_000_000
    const activity = settled({ final_answer: 'Answer', expanded_by_default: true, activity_rows: rows(
      { row_id: 'r', role: 'reasoning', text: 'Planning', created_at: at }, { ...proseRow('p', 'Progress'), created_at: at + 60 }, { ...toolRow('a'), created_at: at + 120 },
    ) })
    const times = (mode: 'compact_worklog' | 'transparent_stream' | 'hide_all_activity', eventTimestamps: boolean) => {
      const view = render(<View activity={activity} mode={mode} eventTimestamps={eventTimestamps} />)
      const shown = [...view.container.querySelectorAll('time')].map((el) => [el.getAttribute('datetime'), el.getAttribute('title')])
      view.unmount()
      return shown
    }
    const full = (s: number) => new Date(s * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' })
    expect(times('transparent_stream', true)).toEqual([at, at + 60, at + 120].map((s) => [new Date(s * 1000).toISOString(), full(s)]))
    expect(times('transparent_stream', false)).toEqual([])
    expect(times('compact_worklog', true)).toEqual([])
    expect(times('hide_all_activity', true)).toEqual([])
  })

  it('preserves chronological transparent mode and suppresses activity in final-only mode', () => {
    const run = liveRun()
    run.emit({ event: 'token', data: { text: 'Progress' } }); run.emit(tool('a'))
    run.emit({ event: 'token', data: { text: 'Answer' } }); run.emit({ event: 'done', data: {} })
    const activity = settled({ final_answer: 'Answer', activity_rows: rows(proseRow('p', 'Progress'), toolRow('a')) })
    const view = render(<View activity={activity} mode="transparent_stream" />)
    expect(view.container.querySelector('.tool-worklog-summary')).toBeNull()
    expect([...view.container.querySelectorAll('.msg-body, [data-tool-id]')].map((el) => el.getAttribute('data-tool-id') ?? el.textContent)).toEqual(['Progress', 'a', 'Answer'])
    view.rerender(<View activity={activity} mode="hide_all_activity" />)
    expect(view.container.textContent).toBe('Answer')
  })

  it('labels a finished live turn with the server\'s terminal outcome and never splits an answer out itself', () => {
    const run = liveRun()
    run.emit({ event: 'interim_assistant', data: { text: 'Still inspecting' } })
    run.emit({ event: 'done', data: { terminal_state: 'completed' } })
    expect(liveActivity(run.turn)).toMatchObject({ finalAnswer: '', status: 'completed', live: true })
    const limited = liveRun()
    limited.emit({ event: 'token', data: { text: 'Partial result' } })
    limited.emit({ event: 'done', data: { terminal_state: 'tool_limit_reached' } })
    expect(liveActivity(limited.turn)).toMatchObject({ finalAnswer: '', status: 'tool_limit_reached' })
    const interrupted = liveRun()
    interrupted.emit(tool('a'))
    interrupted.emit({ event: 'apperror', data: { type: 'interrupted', terminal_state: 'interrupted', message: 'Connection lost' } })
    expect(liveActivity(interrupted.turn).status).toBe('interrupted')
  })

  it.each(['compact_worklog', 'transparent_stream', 'hide_all_activity'] as const)('keeps terminal outcomes visible in %s with and without work', (mode) => {
    const run = liveRun()
    run.emit(tool('a'))
    const base = liveActivity(run.turn)
    const view = render(<View activity={base} mode={mode} />)
    for (const [status, label] of [['no_response', 'No final answer'], ['tool_limit_reached', 'Tool limit reached'], ['compression_exhausted', 'Context limit reached'], ['error', 'The response failed'], ['cancelled', 'Stopped'], ['interrupted', 'Task interrupted']]) {
      for (const items of [base.items, []]) {
        view.rerender(<View activity={{ ...base, status: status!, items }} mode={mode} />)
        expect(screen.getByRole('status')).toHaveTextContent(label!)
      }
    }
  })

  it.each([null, 'u'])('settles tool-limit snapshots once with user identity %s', (userMessageId) => {
    const session: Session = { session_id: 's', title: 'Limited turn', is_streaming: false, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_duplicate: true, can_share: true, source_kind: 'webui', is_messaging_session: false, sort_ts: 0, _messages_offset: 40, messages: [
      { role: 'user', id: 'u', content: 'Inspect' },
      { role: 'assistant', id: 'a', content: 'Working', tool_calls: [{ id: 'a', name: 'read_file' }], _turn_id: 'run' },
      // The server persists the tool-limit outcome and ships it in the settled turn's scene.
      { role: 'assistant', id: 'closing', content: 'Tool budget exhausted; here is the saved explanation.', _turn_id: 'run', _terminal_state: 'tool_limit_reached', _anchor_activity_scene: {
        version: 'activity_scene_v1', final_answer: 'Tool budget exhausted; here is the saved explanation.', terminal_state: 'tool_limit_reached', expanded_by_default: true, activity_rows: [
          { row_id: 'a:prose', order_index: 0, role: 'prose', text: 'Working' },
          { row_id: 'tool:a', order_index: 1, role: 'tool', tool: { id: 'a', name: 'read_file', preview: null, done: true, is_error: false, duration: null, cost_usd: null } },
        ] } },
    ] }
    if (userMessageId === null) session.messages = session.messages?.map((message) => { const copy: Message = { ...message }; delete copy.id; return copy })
    const run = liveRun()
    run.emit(tool('a'))
    run.emit({ event: 'done', data: { session, terminal_state: 'tool_limit_reached' } })
    const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
    try {
      const view = render(<Transcript rows={projectMessages(session.messages ?? [], 40)} live={{ ...run.turn, userMessageId }} assistantName="Assistant" mode="compact_worklog" renderUserMarkdown={false} autoFollow={false} sessionId="s" actions={{}} tts={false} truncated={false} loadedFrom={0} onLoadOlder={() => undefined} loadingOlder={false} emptyState={null} showJumpButtons={false} virtualizeLongTranscripts={false} />)
      expect(view.container.querySelectorAll('.assistant-turn')).toHaveLength(1)
      expect(view.container.querySelector('.live-turn')).toBeNull()
      expect(screen.getByText('Tool budget exhausted; here is the saved explanation.')).toBeVisible()
      expect(screen.getByRole('status')).toHaveTextContent('Tool limit reached')
      view.unmount()
    } finally {
      if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScroll)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
    }
  })

  it.each(['apperror', 'cancel'] as const)('replaces the live turn with the server\'s settled turn on %s', (event) => {
    const session: Session = { session_id: 's', title: 'Failed turn', is_streaming: false, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_duplicate: true, can_share: true, source_kind: 'webui', is_messaging_session: false, sort_ts: 0, messages: [
      { role: 'user', id: 'u', content: 'Inspect' },
      { role: 'assistant', id: 'e', content: '**Error:** boom', _error: true, _turn_id: 'run', _anchor_activity_scene: {
        version: 'activity_scene_v1', final_answer: '**Error:** boom', terminal_state: 'error', expanded_by_default: true, activity_rows: rows(toolRow('a')) } },
    ] }
    const run = liveRun()
    run.emit(tool('a'))
    run.emit(event === 'apperror' ? { event, data: { type: 'error', message: 'boom', session } } : { event, data: { session } })
    const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
    try {
      const view = render(<Transcript rows={projectMessages(session.messages ?? [])} live={run.turn} assistantName="Assistant" mode="compact_worklog" renderUserMarkdown={false} autoFollow={false} sessionId="s" actions={{}} tts={false} truncated={false} loadedFrom={0} onLoadOlder={() => undefined} loadingOlder={false} emptyState={null} showJumpButtons={false} virtualizeLongTranscripts={false} />)
      expect(view.container.querySelector('.live-turn')).toBeNull()
      expect(view.container.querySelector('.tool-worklog-summary')).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByRole('status')).toHaveTextContent('The response failed')
      view.unmount()
    } finally {
      if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScroll)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
    }
  })

  it.each(['compact_worklog', 'transparent_stream', 'hide_all_activity'] as const)('preserves recovered steering boundaries in %s', (mode) => {
    const activity = persistedActivity(projectMessages([sceneCases.steering as Message])[0]!)
    const view = render(<View activity={activity} mode={mode} />)
    if (mode === 'compact_worklog') fireEvent.click(view.container.querySelector('.tool-worklog-summary')!)
    expect(view.container.querySelector('[data-activity-steering]')).toHaveTextContent('Stop after the next sleep')
    expect(view.container.querySelectorAll('[data-activity-sequence-group]')).toHaveLength(0)
    if (mode === 'compact_worklog') expect(partKinds(view.container)).toEqual(['prose', 'tool', 'steering', 'tool', 'prose'])
    if (mode === 'hide_all_activity') {
      expect(view.container.querySelectorAll('[data-tool-id]')).toHaveLength(0)
      expect(screen.getByText('Done.')).toBeVisible()
    }
  })

  /** Opens a collapsed worklog and returns its summary. */
  const openWorklog = (view: ReturnType<typeof render>) => {
    const summary = view.container.querySelector('.tool-worklog-summary')!
    if (summary.getAttribute('aria-expanded') === 'false') fireEvent.click(summary)
    return summary
  }

  it('restores an explicit final answer outside the worklog', () => {
    const view = render(<View activity={persistedActivity(projectMessages([sceneCases.explicitFinal as Message])[0]!)} />)
    openWorklog(view)
    expect(view.container.querySelector('[data-tool-id="call-1"]')).not.toBeNull()
    expect(screen.getAllByText('Done.')).toHaveLength(1)
    expect(view.container.querySelector('.activity-body')).not.toHaveTextContent('Done.')
  })

  it('restores a steer still running with no answer yet after the prose before it', () => {
    const view = render(<View activity={persistedActivity(projectMessages([sceneCases.activeSteering as Message])[0]!)} />)
    const summary = openWorklog(view)
    expect(view.container.querySelector('[data-activity-steering]')).toHaveTextContent('Stop now')
    expect(view.container.querySelectorAll('[data-activity-sequence-group]')).toHaveLength(0)
    expect(partKinds(view.container)).toEqual(['prose', 'steering'])
    expect(view.container.querySelector('[data-final-answer]')).toBeNull()
    expect(summary).not.toHaveTextContent('Worked')
    expect(screen.getByText('First phase.')).toBeVisible()
  })

  it('keeps a consumed steer visible as a user message between Worked phases after the turn settles', () => {
    const steering = { row_id: 'steering:s1', role: 'steering', text: 'Check b too', steering: { steer_id: 's1', consumed: true, submitted_at: 1, consumed_at: 2 } }
    const view = render(<View activity={settled({ activity_rows: rows(toolRow('a'), steering, toolRow('b')), final_answer: 'Done.' })} />)
    const steer = screen.getByText(/Check b too/)
    expect(steer).toBeVisible()
    expect(steer.closest('[data-role="user"]')).not.toBeNull()
    expect(view.container.querySelectorAll('.tool-worklog-summary')).toHaveLength(2)
  })

  it('shows prose-only answers without empty worklogs', () => {
    const row = groupAssistantTurns(projectMessages([{ role: 'assistant', id: 1, content: 'Answer' }]))[0]!
    const view = render(<View activity={persistedActivity(row)} />)
    expect(view.container.querySelector('.activity')).toBeNull()
    expect(screen.getByText('Answer')).toBeVisible()
  })
})

describe('thinking card disclosure across settle (TAL-1175)', () => {
  const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')
  beforeEach(() => { Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() }) })
  afterEach(() => {
    if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScroll)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
  })
  const transcript = (messages: Message[], live: LiveTurn | null, mode: 'compact_worklog' | 'transparent_stream') => <Transcript rows={projectMessages(messages)} live={live} assistantName="Assistant" mode={mode} renderUserMarkdown={false} autoFollow={false} sessionId="s" actions={{}} tts={false} truncated={false} loadedFrom={0} onLoadOlder={() => undefined} loadingOlder={false} emptyState={null} showJumpButtons={false} virtualizeLongTranscripts={false} />
  const thinking = (container: HTMLElement) => [...container.querySelectorAll('.thinking-card-header')].map((el) => el.getAttribute('aria-expanded'))
  const toolOpen = (container: HTMLElement) => container.querySelector('[data-tool-id="a"] .tool-card-header')?.getAttribute('aria-expanded')

  it.each(['transparent_stream', 'compact_worklog'] as const)('keeps a thinking card opened while live open once its turn settles, and across a remount (%s)', (mode) => {
    const run = liveRun()
    run.emit({ event: 'reasoning', data: { text: 'Planning', disclosure_key: 'turn:reasoning:0' } })
    run.emit(tool('a'))
    run.emit(completed('a'))
    run.emit({ event: 'reasoning', data: { text: 'Checking', disclosure_key: 'turn:reasoning:1' } })
    run.emit({ event: 'token', data: { text: 'Answer' } })
    const user: Message = { role: 'user', content: 'Inspect', _turn_id: 'turn' }
    const view = render(transcript([user], run.turn, mode))
    expect(thinking(view.container)).toEqual(['false', 'false'])
    fireEvent.click(view.container.querySelector('.thinking-card-header')!)
    fireEvent.click(view.container.querySelector('[data-tool-id="a"] .tool-card-header')!)
    expect(thinking(view.container)).toEqual(['true', 'false'])
    expect(toolOpen(view.container)).toBe('true')

    const settledMessages: Message[] = [user, { role: 'assistant', id: 'settled', content: 'Answer', _turn_id: 'turn', _anchor_activity_scene: { version: 'activity_scene_v1', terminal_state: 'completed', final_answer: 'Answer', expanded_by_default: false, activity_rows: rows(
      { row_id: 'settled:reasoning', role: 'reasoning', text: 'Planning', titles: [], disclosure_key: 'turn:reasoning:0' }, toolRow('a'), { row_id: 'settled:reasoning:2', role: 'reasoning', text: 'Checking', titles: [], disclosure_key: 'turn:reasoning:1' },
    ) } }]
    const session: Session = { session_id: 's', title: 'Settled', is_streaming: false, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_duplicate: true, can_share: true, source_kind: 'webui', is_messaging_session: false, sort_ts: 0, messages: settledMessages }
    run.emit({ event: 'done', data: { session } })
    view.rerender(transcript(settledMessages, run.turn, mode))
    expect(view.container.querySelector('.live-turn')).toBeNull()
    if (mode === 'compact_worklog') fireEvent.click(view.container.querySelector('.tool-worklog-summary')!)
    expect(thinking(view.container)).toEqual(['true', 'false'])
    expect(toolOpen(view.container)).toBe('true')

    view.unmount()
    const remount = render(transcript(settledMessages, null, mode))
    expect(thinking(remount.container)).toEqual(['true', 'false'])
    expect(toolOpen(remount.container)).toBe('true')
  })

  it('still toggles a thinking card the server sent without a disclosure key', () => {
    const view = render(<View mode="transparent_stream" activity={settled({ activity_rows: rows({ row_id: 'r', role: 'reasoning', text: 'Planning', titles: [] }, toolRow('a')) })} />)
    const header = view.container.querySelector('.thinking-card-header')!
    expect(header).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(header)
    expect(header).toHaveAttribute('aria-expanded', 'true')
    expect(view.container.querySelector('.thinking-card-body')).toHaveTextContent('Planning')
    fireEvent.click(header)
    expect(header).toHaveAttribute('aria-expanded', 'false')
  })
})

describe('a running turn with no journal to replay (TAL-374)', () => {
  const example = { messages: MessageSchema.array().parse((JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/web-session.json'), 'utf8')) as { running_scene_session: { messages: unknown } }).running_scene_session.messages) }
  const streamId = 'contract-run-r'
  /** A live turn attached without replay: it streams only what follows the rows the server persisted. */
  function attached() {
    let state = streamReducer(initialStreamState, { type: 'attach', sessionId: 's', streamId, now: 0, replay: false })
    let seq = 0
    return {
      emit(event: ChatEvent) { state = streamReducer(state, { type: 'event', sessionId: 's', streamId, event, lastEventId: `${streamId}:${String(++seq)}`, now: seq }) },
      get turn() { return state.turns.s! },
    }
  }
  const transcript = (messages: Message[], live: LiveTurn | null) => <Transcript rows={projectMessages(messages)} live={live} assistantName="Assistant" mode="compact_worklog" renderUserMarkdown={false} autoFollow={false} sessionId="s" actions={{}} tts={false} truncated={false} loadedFrom={0} onLoadOlder={() => undefined} loadingOlder={false} emptyState={null} showJumpButtons={false} virtualizeLongTranscripts={false} />
  /** Each assistant turn's blocks in document order: reasoning, tool cards and prose. */
  const blocks = (container: HTMLElement) => [...container.querySelectorAll('.assistant-turn')].map((turn) => [...turn.querySelectorAll('.thinking-card, [data-tool-id], .msg-body')].map((el) => (el.matches('.thinking-card') ? 'reasoning' : el.matches('[data-tool-id]') ? `tool:${el.getAttribute('data-tool-id') ?? ''}` : (el.textContent ?? '').trim())))
  const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')
  beforeEach(() => { Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() }) })
  afterEach(() => {
    if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScroll)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
  })

  it('shows every persisted row open with no Worked disclosure or outcome, continues it with live rows, and settles to the completed scene once', () => {
    const run = attached()
    const view = render(transcript(example.messages, run.turn))
    const [, running] = view.container.querySelectorAll('.assistant-turn')
    expect(blocks(view.container).slice(0, 2)).toEqual([['Earlier answer.'], ['reasoning', 'Reading a.txt.', 'tool:contract-read', 'Now b.txt.']])
    expect(running!.querySelector('.tool-worklog-summary')).toBeNull()
    expect(running!.querySelector('[role="status"]')).toBeNull()
    expect(running!.querySelector('[data-final-answer]')).toBeNull()

    // Live frames append after the persisted rows; neither replaces the other.
    run.emit({ event: 'token', data: { text: 'Reading b.txt.' } })
    run.emit(tool('b'))
    view.rerender(transcript(example.messages, run.turn))
    expect(blocks(view.container)).toEqual([['Earlier answer.'], ['reasoning', 'Reading a.txt.', 'tool:contract-read', 'Now b.txt.'], ['Reading b.txt.', 'tool:b']])

    // The settled scene replaces both, once.
    const settledMessages = example.messages.map((message) => {
      const scene = message._anchor_activity_scene
      if (scene?.terminal_state !== 'running') return message
      return { ...message, _anchor_activity_scene: { ...scene, terminal_state: 'completed', final_answer: 'Both read.', expanded_by_default: false, activity_rows: rows(...scene.activity_rows, proseRow('b:prose', 'Reading b.txt.'), toolRow('b')) } }
    })
    const session: Session = { session_id: 's', title: 'Running', is_streaming: false, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_duplicate: true, can_share: true, source_kind: 'webui', is_messaging_session: false, sort_ts: 0, messages: settledMessages }
    run.emit({ event: 'done', data: { session } })
    view.rerender(transcript(settledMessages, run.turn))
    expect(view.container.querySelector('.live-turn')).toBeNull()
    expect(blocks(view.container)).toEqual([['Earlier answer.'], ['reasoning', 'Reading a.txt.', 'tool:contract-read', 'Now b.txt.', 'Reading b.txt.', 'tool:b', 'Both read.']])
    expect(view.container.querySelectorAll('.tool-worklog-summary')).toHaveLength(1)
  })

  it('updates a running scene\'s tool in place from its live completion instead of adding a second card', () => {
    // The call persisted before its result: the scene shows the tool still running.
    const messages = example.messages.map((message) => {
      const scene = message._anchor_activity_scene
      if (scene?.terminal_state !== 'running') return message
      return { ...message, _anchor_activity_scene: { ...scene, activity_rows: scene.activity_rows.map((row) => (row.tool ? { ...row, tool: { ...row.tool, done: false, result: null } } : row)) } }
    })
    const run = attached()
    const view = render(transcript(messages, run.turn))
    const card = () => view.container.querySelectorAll('[data-tool-id="contract-read"]')
    expect(card()).toHaveLength(1)
    run.emit({ event: 'tool_complete', data: { id: 'contract-read', name: 'read_file', kind: 'read', target: 'a.txt', result_view: { text: 'A' } } })
    run.emit({ event: 'token', data: { text: 'Reading b.txt.' } })
    view.rerender(transcript(messages, run.turn))
    expect(blocks(view.container)).toEqual([['Earlier answer.'], ['reasoning', 'Reading a.txt.', 'tool:contract-read', 'Now b.txt.'], ['Reading b.txt.']])
    expect(card()).toHaveLength(1)
    expect(card()[0]).toHaveAttribute('data-tool-done', '1')
  })

  it('marks only the newest row active: the persisted tail until live frames arrive, then the live tail', () => {
    const messages: Message[] = [
      { role: 'user', content: 'Go', _turn_id: streamId },
      { role: 'assistant', id: 'r1', content: 'Looking.', _turn_id: streamId, _anchor_activity_scene: { version: 'activity_scene_v1', terminal_state: 'running', final_answer: '', expanded_by_default: true, activity_rows: rows(proseRow('r1:prose', 'Looking.'), { row_id: 'r1:reasoning', role: 'reasoning', text: 'Still planning', titles: [] }) } },
    ]
    const run = attached()
    const view = render(transcript(messages, run.turn))
    const active = () => [...view.container.querySelectorAll('[data-reasoning-active]')].map((el) => (el.closest('.live-turn') ? 'live' : 'persisted'))
    expect(active()).toEqual(['persisted'])
    run.emit({ event: 'reasoning', data: { text: 'Comparing' } })
    view.rerender(transcript(messages, run.turn))
    expect(active()).toEqual(['live'])
  })
})

describe('live turn motion (TAL-1753)', () => {
  let motion: ReturnType<typeof stubAnimate>
  afterEach(() => { motion.restore(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
  const live = (run: ReturnType<typeof liveRun>, mode: 'compact_worklog' | 'transparent_stream' = 'transparent_stream') => <View mode={mode} activity={liveActivity(run.turn)} />
  /** Settled Worked turn: its outer summary and the body it controls. */
  const worked = (container: HTMLElement) => {
    const summary = container.querySelector<HTMLElement>('.tool-worklog-group:not(.activity-sequence-group) > .tool-worklog-summary')!
    return { summary, body: container.querySelector<HTMLElement>(`#${CSS.escape(summary.getAttribute('aria-controls')!)}`)! }
  }

  it('opens each row that arrives in a running turn once, and never the rows it entered with or earlier steps above them', () => {
    motion = stubAnimate()
    const run = liveRun()
    run.emit(tool('a'))
    const view = render(live(run))
    // Entering a running turn (a session switch, a virtual row scrolling back) opens nothing.
    expect(motion.reveals()).toHaveLength(0)
    for (const id of ['b', 'c', 'd']) {
      run.emit(tool(id))
      view.rerender(live(run))
    }
    expect(motion.reveals().map((call) => call.el.getAttribute('data-tool-id'))).toEqual(['b', 'c', 'd'])
    expect(motion.reveals()[0]!.keyframes[0]).toMatchObject({ height: '0px', opacity: 0 })
    expect(motion.reveals()[0]!.keyframes.at(-1)).toMatchObject({ opacity: 1 })
    // Steps loaded above the rows already shown are history, not arrivals.
    const activity = liveActivity(run.turn)
    const first = activity.items[0]!
    if (first.kind !== 'tool') throw new Error('expected a tool row')
    view.rerender(<View mode="transparent_stream" activity={{ ...activity, items: [{ ...first, key: 'earlier', call: { ...first.call, id: 'earlier' } }, ...activity.items] }} />)
    expect(view.container.querySelector('[data-tool-id="earlier"]')).not.toBeNull()
    expect(motion.reveals()).toHaveLength(3)
  })

  it.each([
    ['a tool row finishing', 'transparent_stream', '[data-tool-id="a"] .tool-card-name-label', 'Reading a.txt', 'Read a.txt', (run: ReturnType<typeof liveRun>) => run.emit(completed('a'))],
    ['the live activity summary', 'compact_worklog', '.activity-sequence-group > .tool-worklog-summary .tool-worklog-label', 'Reading b.txt', 'Reading next.txt', (run: ReturnType<typeof liveRun>) => run.emit(tool('next'))],
  ] as const)('crossfades %s in one slot that eases between the two widths', async (_, mode, label, before, after, change) => {
    motion = stubAnimate()
    // Width in proportion to the text, so the slot's start and end widths are the two labels'.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return { width: (this.textContent ?? '').length * 7 } as DOMRect })
    const run = liveRun()
    run.emit(tool('a'))
    run.emit(tool('b'))
    const view = render(live(run, mode))
    const slot = view.container.querySelector<HTMLElement>(label)!
    expect(slot).toHaveTextContent(before)
    change(run)
    view.rerender(live(run, mode))
    const part = (el: Element) => el === slot ? 'slot' : el.hasAttribute('data-swap-out') ? `out:${el.textContent ?? ''}` : el.hasAttribute('data-swap-in') ? `in:${el.textContent ?? ''}` : 'other'
    const swap = motion.calls.filter((call) => slot.contains(call.el))
    expect(swap.map((call) => [part(call.el), call.keyframes])).toEqual([
      ['slot', [{ width: `${before.length * 7}px` }, { width: `${after.length * 7}px` }]],
      [`out:${before}`, [{ opacity: 1 }, { opacity: 0, transform: 'translateY(-3px)' }]],
      [`in:${after}`, [{ opacity: 0 }, { opacity: 1 }]],
    ])
    await act(() => Promise.resolve(swap[2]!.finish()))
    expect(slot.querySelector('[data-swap-out], [data-swap-in]')).toBeNull()
    expect(slot).toHaveTextContent(after)
  })

  it('opens and shuts a settled Worked body by height, and a click mid-motion reverses it without leaving styles behind', async () => {
    motion = stubAnimate()
    const view = render(<View activity={settled({ final_answer: 'Done', activity_rows: rows(toolRow('a'), proseRow('p', 'Between'), toolRow('b')) })} />)
    const { summary, body } = worked(view.container)
    expect(body.hidden).toBe(true)
    fireEvent.click(summary)
    expect(motion.reveals().map((call) => call.el)).toEqual([body])
    const [opening] = motion.reveals()
    expect(opening!.keyframes[0]).toMatchObject({ height: '0px', opacity: 0 })
    expect(motion.calls.find((call) => 'rotate' in call.keyframes[0]!)?.keyframes).toEqual([{ rotate: '0deg' }, { rotate: '90deg' }])
    await act(() => Promise.resolve(opening!.finish()))
    expect([summary.getAttribute('aria-expanded'), body.hidden]).toEqual(['true', false])

    fireEvent.click(summary)
    const closing = motion.reveals()[1]!
    expect(closing.keyframes.at(-1)).toMatchObject({ height: '0px', opacity: 0 })
    // Still drawn while it folds.
    expect([summary.getAttribute('aria-expanded'), body.hidden]).toEqual(['false', false])
    fireEvent.click(summary)
    expect(closing.cancel).toHaveBeenCalled()
    const reopening = motion.reveals()[2]!
    await act(() => Promise.resolve(reopening.finish()))
    expect([summary.getAttribute('aria-expanded'), body.hidden, body.getAttribute('style')]).toEqual(['true', false, null])

    fireEvent.click(summary)
    await act(() => Promise.resolve(motion.reveals()[3]!.finish()))
    expect([summary.getAttribute('aria-expanded'), body.hidden, body.getAttribute('style')]).toEqual(['false', true, null])
  })

  it('keeps a group open that Expand all reopens while its fold is still running', async () => {
    motion = stubAnimate()
    const view = render(<View activity={settled({ final_answer: 'Done', activity_rows: rows(toolRow('a'), toolRow('b')) })} />)
    fireEvent.click(worked(view.container).summary)
    await act(() => Promise.resolve(motion.reveals()[0]!.finish()))
    const group = view.container.querySelector<HTMLElement>('.activity-sequence-group > .tool-worklog-summary')!
    const body = view.container.querySelector<HTMLElement>(`#${CSS.escape(group.getAttribute('aria-controls')!)}`)!
    fireEvent.click(group)
    await act(() => Promise.resolve(motion.reveals()[1]!.finish()))
    fireEvent.click(group)
    const folding = motion.reveals()[2]!
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }))
    await act(() => Promise.resolve(folding.finish()))
    expect([group.getAttribute('aria-expanded'), body.hidden]).toEqual(['true', false])
  })

  it('moves nothing under reduced motion and reaches the same end states', () => {
    motion = stubAnimate({ reduced: true })
    const run = liveRun()
    run.emit(tool('a'))
    const view = render(live(run))
    run.emit(completed('a'))
    run.emit(tool('b'))
    view.rerender(live(run))
    expect(view.container.querySelector('[data-tool-id="b"]')).not.toBeNull()
    expect(view.container.querySelector('[data-tool-id="a"] .tool-card-name-label')).toHaveTextContent('Read a.txt')
    expect(view.container.querySelector('[data-swap-out]')).toBeNull()
    view.unmount()

    const settledView = render(<View activity={settled({ final_answer: 'Done', activity_rows: rows(toolRow('a')) })} />)
    const { summary, body } = worked(settledView.container)
    fireEvent.click(summary)
    expect([summary.getAttribute('aria-expanded'), body.hidden]).toEqual(['true', false])
    fireEvent.click(summary)
    expect([summary.getAttribute('aria-expanded'), body.hidden]).toEqual(['false', true])
    expect(motion.calls).toHaveLength(0)
  })
})

describe('recovered worklog history', () => {
  const message = canonicalScene.session.messages[0]! as unknown as Message
  const scene = message._anchor_activity_scene!
  it.each([false, true])('keeps the canonical scene\'s order and nested reasoning when earlier steps load: paginated %s', async (paginated) => {
    vi.mocked(fetchAnchorScene).mockResolvedValue({ scene_ref: 'canonical-scene', start: 0, end: 2, total: 3, complete: true, rows: scene.activity_rows.slice(0, 2) })
    const shipped = { ...message, _anchor_activity_scene: { ...scene, activity_rows_offset: paginated ? 2 : 0, activity_scene_ref: 'canonical-scene', activity_rows: paginated ? scene.activity_rows.slice(2) : scene.activity_rows } } as Message
    const activity = persistedActivity(groupAssistantTurns(projectMessages([shipped]))[0]!)
    const view = render(<QueryClientProvider client={testQueryClient()}><WorklogDisclosureProvider scope="profile/s"><TurnActivityView activity={activity} mode="compact_worklog" sessionId="abc123" /></WorklogDisclosureProvider></QueryClientProvider>)
    fireEvent.click(view.container.querySelector('.tool-worklog-summary')!)
    if (paginated) fireEvent.click(screen.getByRole('button', { name: 'Show 2 earlier steps' }))
    expect(await screen.findByText('Before tool.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /earlier steps/ })).toBeNull()
    expect(fetchAnchorScene).toHaveBeenCalledTimes(paginated ? 1 : 0)
    fireEvent.click(view.container.querySelector('[data-activity-sequence-group] > button')!)
    fireEvent.click(screen.getByRole('button', { name: 'Planning implementation' }))
    expect(screen.getByText('I should inspect now.')).toBeInTheDocument()
    const order = [...view.container.querySelectorAll('.msg-body, .thinking-card, [data-tool-id]')].map((node) => node.getAttribute('data-tool-id') ?? (node.classList.contains('thinking-card') ? 'thinking' : node.textContent))
    expect(order).toEqual(['Before tool.', 'thinking', 'call-1', 'After tool.'])
  })
})
