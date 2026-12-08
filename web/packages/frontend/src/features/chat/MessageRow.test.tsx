import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { AssistantMessageRow, BackgroundUpdateRow, NoticeRow, UserMessageRow } from './MessageRow'
import { Transcript } from './Transcript'
import { preloadMarkdownRenderer } from './render/Markdown'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Message } from '@maudecode/talaria-web-contracts'
import type { TurnSummaryPart } from '@maudecode/talaria-web-contracts'
import { groupAssistantTurns } from './turnActivity'
import { projectMessages } from './useTranscript'

afterEach(cleanup)
// The client entry preloads the renderer before any history arrives; a transcript holds its rows until then (TAL-2410).
beforeAll(() => preloadMarkdownRenderer())

describe('server-issued activity rows', () => {
  it('renders future kinds and peer senders through the shared branded line without leaking model instructions', () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
    const { messages } = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/talaria-activities.json'), 'utf8')) as { messages: Message[] }
    const view = render(<Transcript rows={projectMessages(messages)} live={null} assistantName="Assistant" mode="compact_worklog" renderUserMarkdown={false} autoFollow={false} sessionId="s" actions={{}} tts={false} truncated={false} loadedFrom={0} onLoadOlder={() => undefined} loadingOlder={false} emptyState={null} showJumpButtons={false} virtualizeLongTranscripts={false} />)
    expect(view.container.querySelectorAll('[data-role="activity"]')).toHaveLength(3)
    expect(view.container.querySelector('[data-role="user"]')).toBeNull()
    expect(screen.getByRole('link', { name: 'Decision review submitted · Example review' })).toHaveAttribute('href', expect.stringContaining('/decisions/dr_01234567'))
    expect(screen.getByText('Finished a future activity')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Message from Reviewer' })).toHaveAttribute('href', expect.stringContaining('/session/synthetic-reviewer'))
    expect(view.container.textContent).not.toContain('Read the review through the decision tool.')
    expect(view.container.textContent).not.toContain('A private model instruction.')
    expect(screen.getByText('Check the result.')).not.toBeVisible()
    fireEvent.click(view.container.querySelector('summary')!)
    expect(screen.getByText('Check the result.')).toBeVisible()
  })
})

describe('UserMessageRow attachments', () => {
  it('renders a filename-only attachment as a plain chip and links one with a stored path (TAL-277)', () => {
    const row = { index: 0, key: 'u0', message: { role: 'user', content: 'look', attachments: [{ name: 'example.png', filename: 'example.png' }, { name: 'upload.txt', path: '/uploads/upload.txt' }] } }
    render(<UserMessageRow row={row} renderMarkdown={false} sessionId="abc123def456" actions={{}} />)
    const legacy = screen.getByText('example.png')
    expect(legacy.tagName).toBe('SPAN')
    expect(legacy.closest('a')).toBeNull()
    expect(screen.queryByRole('img', { name: 'example.png' })).toBeNull()
    expect(screen.getByRole('link', { name: 'upload.txt' }).getAttribute('href')).toContain('upload.txt')
  })
})

describe('server-collapsed bodies (TAL-456)', () => {
  const full = `${'Opening line.\n'.repeat(3)}${'tail '.repeat(900)}`

  it('shows a long user message as its excerpt until the reader expands it, and copies the whole text', () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const row = { index: 0, key: 'u0', message: { role: 'user', content: full, _display_truncated: true, _display_excerpt: 'Opening line.' } }
    const view = render(<UserMessageRow row={row} renderMarkdown={false} sessionId={undefined} actions={{}} />)
    const body = () => view.container.querySelector('.msg-body')?.textContent
    expect(body()).toBe('Opening line.')
    fireEvent.click(screen.getByRole('button', { name: 'Show full message' }))
    expect(body()).toBe(full)
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }))
    expect(body()).toBe('Opening line.')
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith(full)
  })

  it('leaves a message the server did not collapse whole, with no toggle', () => {
    const view = render(<UserMessageRow row={{ index: 0, key: 'u0', message: { role: 'user', content: 'short' } }} renderMarkdown={false} sessionId={undefined} actions={{}} />)
    expect(view.container.querySelector('.msg-body')?.textContent).toBe('short')
    expect(screen.queryByRole('button', { name: 'Show full message' })).toBeNull()
  })

  it('shows a long final answer as the scene excerpt until expanded', async () => {
    const scene = { version: 'activity_scene_v1' as const, activity_rows: [], final_answer: full, final_answer_excerpt: 'Opening line.', terminal_state: 'completed' }
    const row = groupAssistantTurns(projectMessages([{ role: 'assistant', id: 1, content: full, _anchor_activity_scene: scene }]))[0]!
    const view = render(<AssistantMessageRow row={row} name="Assistant" mode="compact_worklog" actions={{}} tts={false} isLast />)
    const answer = () => view.container.querySelector('[data-final-answer="1"]')?.textContent?.trim()
    await waitFor(() => { expect(answer()).toBe('Opening line.') }, { timeout: 5000 })
    fireEvent.click(screen.getByRole('button', { name: 'Show full message' }))
    expect(answer()).toContain('tail tail')
  })
})

describe('assistant reply copy', () => {
  it('omits the footer Copy button when the server omits eligibility', () => {
    const row = groupAssistantTurns(projectMessages([{ role: 'assistant', id: 1, content: 'Final answer' }]))[0]!
    render(<AssistantMessageRow row={row} name="Assistant" mode="compact_worklog" actions={{}} tts={false} isLast />)
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
  })

  it('copies a partial reply when there is no final answer', () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const row = groupAssistantTurns(projectMessages([{ role: 'assistant', id: 1, content: 'Partial output', _partial: true, _copy_button: true }]))[0]!
    render(<AssistantMessageRow row={row} name="Assistant" mode="compact_worklog" actions={{}} tts={false} isLast />)
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith('Partial output')
  })
})

describe('reply token usage (TAL-1076)', () => {
  const usage = { input_tokens: 12_345, output_tokens: 678, cache_read_tokens: 9_000, cache_write_tokens: 120, estimated_cost: 0.0123, cache_hit_percent: 73 }
  const reply = (extra: Partial<Message> = {}) => groupAssistantTurns(projectMessages([{ role: 'assistant', id: 1, content: 'Done.', _turnDuration: 4.25, _usedModel: 'test-model', ...extra }]))[0]!

  it('shows nothing for an older reply without a record or with the setting off', () => {
    const { rerender } = render(<AssistantMessageRow row={reply()} name="Assistant" mode="compact_worklog" actions={{}} tts={false} tokenUsage isLast />)
    expect(screen.queryByRole('button', { name: /Token usage/ })).toBeNull()
    expect(screen.getByText('4s · test-model')).toBeTruthy()
    rerender(<AssistantMessageRow row={reply({ _turnUsage: usage })} name="Assistant" mode="compact_worklog" actions={{}} tts={false} isLast />)
    expect(screen.queryByRole('button', { name: /Token usage/ })).toBeNull()
  })
})

describe('reply turn duration (TAL-2321)', () => {
  it('shows a turn under half a second as <1s instead of hiding it', () => {
    render(<AssistantMessageRow row={groupAssistantTurns(projectMessages([{ role: 'assistant', id: 1, content: 'Done.', _turnDuration: 0.2, _usedModel: 'test-model' }]))[0]!} name="Assistant" mode="compact_worklog" actions={{}} tts={false} isLast />)
    expect(screen.getByText('<1s · test-model')).toBeTruthy()
  })
})

describe('reply token speed (TAL-2150)', () => {
  const usage = { input_tokens: 12_345, output_tokens: 678, cache_read_tokens: 9_000, cache_write_tokens: 120, estimated_cost: 0.0123, cache_hit_percent: 73 }
  const reply = (extra: Partial<Message> = {}) => groupAssistantTurns(projectMessages([{ role: 'assistant', id: 1, content: 'Done.', _turnDuration: 4.25, _usedModel: 'test-model', _turnUsage: usage, ...extra }]))[0]!

  it.each([[false, false], [false, true], [true, false], [true, true]])('shows the speed with tps %s and token usage %s, each on its own', (tps, tokenUsage) => {
    render(<AssistantMessageRow row={reply({ _turnTps: 41.6 })} name="Assistant" mode="compact_worklog" actions={{}} tts={false} tokenUsage={tokenUsage} tps={tps} isLast />)
    const speed = screen.queryByText('42 tok/s')
    expect(speed !== null).toBe(tps)
    if (speed) { expect(speed).toHaveAttribute('title', '41.6 tok/s'); expect(speed).toHaveClass('tabular-nums') }
    expect(screen.queryByRole('button', { name: /Token usage/ }) !== null).toBe(tokenUsage)
  })

})

describe('reply turn summary (TAL-2339)', () => {
  const reply = (summary?: unknown) => groupAssistantTurns(projectMessages([{ role: 'assistant', id: 1, content: 'Done.', _turnDuration: 12, _usedModel: 'test-model',
    _anchor_activity_scene: { version: 'activity_scene_v1', activity_rows: [], final_answer: 'Done.', terminal_state: 'completed', ...(summary === undefined ? {} : { turn_summary: summary as TurnSummaryPart[] }) } }]))[0]!
  const footer = (container: HTMLElement) => container.querySelector<HTMLElement>('.msg-foot')!

  it('follows the duration and model on the footer\'s line, each part in the reader\'s words', () => {
    const { container } = render(<AssistantMessageRow row={reply([{ key: 'files_changed', count: 3 }, { key: 'memories_saved', count: 1 }, { key: 'schedules_changed', count: 1 }, { key: 'messages_sent', count: 2 }])} name="Assistant" mode="compact_worklog" actions={{}} tts={false} isLast />)
    const meta = footer(container).querySelector<HTMLElement>('.msg-run-meta')!
    expect(meta.textContent).toBe('12s · test-model · Changed 3 files · Saved 1 memory · Changed 1 schedule · Sent 2 messages')
    expect(meta.querySelector('.msg-turn-summary')?.textContent).toBe('Changed 3 files · Saved 1 memory · Changed 1 schedule · Sent 2 messages')
    expect(meta.title).toBe(meta.textContent)
    expect(footer(container).dataset.turnSummary).toBe('1')
  })

  it('adds nothing for a turn that changed nothing, from an older server, or for a part a newer server adds', () => {
    for (const summary of [[], undefined, [{ key: 'widgets_built', count: 4 }]]) {
      const { container, unmount } = render(<AssistantMessageRow row={reply(summary)} name="Assistant" mode="compact_worklog" actions={{}} tts={false} isLast />)
      expect(footer(container).querySelector('.msg-run-meta')?.textContent).toBe('12s · test-model')
      expect(footer(container).querySelector('.msg-turn-summary')).toBeNull()
      expect(footer(container).dataset.turnSummary).toBeUndefined()
      unmount()
    }
  })
})

describe('background updates (TAL-460)', () => {
  const fixture = (): Message[] => (JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/web-session.json'), 'utf8')) as { background_update_session: { messages: Message[] } }).background_update_session.messages

  it('shows a wakeup as one completion line per result, and the full notification when expanded', () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const message = fixture().find((m) => m.message_id === 'wakeup-mixed-user')!
    const view = render(<BackgroundUpdateRow row={{ index: 2, key: 'w', message }} />)
    const disclosure = view.container.querySelector('details')!
    expect(disclosure.open).toBe(false)
    const lines = [...disclosure.querySelectorAll('summary li')].map((li) => li.textContent)
    expect(lines).toEqual(['Audit the PVC backups', 'make test'])
    expect(disclosure.querySelector('summary')?.textContent).toContain('make test')
    fireEvent.click(disclosure.querySelector('summary')!)
    expect(disclosure.open).toBe(true)
    expect(disclosure.querySelector('.msg-body')?.textContent).toBe(message.content)
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith(message.content)
  })

  it('puts each reply under its lines, shows nothing of a silent reply, and leaves a user turn as written', () => {
    const messages = fixture()
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
    const view = render(<Transcript rows={projectMessages(messages)} live={null} assistantName="Assistant" mode="compact_worklog" renderUserMarkdown={false} autoFollow={false} sessionId="s" actions={{}} tts={false} truncated={false} loadedFrom={0} onLoadOlder={() => undefined} loadingOlder={false} emptyState={null} showJumpButtons={false} virtualizeLongTranscripts={false} />)
    const order = [...view.container.querySelectorAll('[data-message-key]')].map((el) => `${el.getAttribute('data-role') ?? ''}:${el.getAttribute('data-message-key') ?? ''}`)
    const key = (id: string) => String(messages.findIndex((m) => m.message_id === id))
    const keyOf = (id: string) => projectMessages(messages).find((r) => r.message.message_id === id)?.key ?? key(id)
    expect(order).toEqual([
      `user:${keyOf('typed-marker-user')}`, `assistant:${keyOf('typed-marker-reply')}`,
      `activity:${keyOf('wakeup-mixed-user')}`, `assistant:${keyOf('wakeup-mixed-reply')}`,
      `activity:${keyOf('wakeup-legacy-user')}`, `assistant:${keyOf('wakeup-legacy-reply')}`,
      `activity:${keyOf('wakeup-silent-user')}`,
      // TAL-1990: the server's continuation after an Update anyway is an automatic row too, with its reply under it.
      `activity:${keyOf('continuation-user')}`, `assistant:${keyOf('continuation-reply')}`,
      `user:${keyOf('user-no-reply')}`, `assistant:${keyOf('user-no-reply-answer')}`,
    ])
    expect(view.container.querySelector(`[data-message-key="${keyOf('wakeup-silent-user')}"] summary`)).toHaveTextContent('./backup.sh')
    expect(view.container.textContent).not.toContain('[SILENT]')
    expect(view.container.querySelector(`[data-message-key="${keyOf('user-no-reply-answer')}"]`)).toHaveTextContent('NO_REPLY')
  })

  it('renders all server review states in exactly one leading icon slot without visible status words', () => {
    const states = ['waiting', 'reviewing', 'reviewed', 'failed', 'unknown'] as const
    const icons = ['lucide-clock', 'lucide-loader-circle', 'lucide-check', 'lucide-triangle-alert', 'lucide-circle-help']
    const message: Message = { role: 'user', content: 'Result details', _background_update: { kind: 'delegation', attention: false, count: 5, summary: 'Results', review_state: 'reviewed', lines: states.map((state) => ({ kind: 'agent', status: 'completed', label: `Goal ${state}`, review_state: state })) } }
    const view = render(<BackgroundUpdateRow row={{ index: 0, key: 'review', message }} />)
    const lines = [...view.container.querySelectorAll('summary li')]
    expect(lines).toHaveLength(5)
    lines.forEach((line, i) => {
      expect(line.textContent).toBe(`Goal ${states[i]}`)
      expect(line.querySelectorAll('svg')).toHaveLength(1)
      expect(line.firstElementChild).toHaveClass(icons[i]!)
      expect(line).toHaveAttribute('aria-label', expect.stringContaining('result'))
      expect(line).toHaveAttribute('title', line.getAttribute('aria-label'))
    })
    expect(lines[1]!.firstElementChild).toHaveClass('animate-spin')
  })

})

describe('compaction markers (TAL-305)', () => {
  const fixture = (): Message[] => (JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/web-session.json'), 'utf8')) as { marker_session: { messages: Message[] } }).marker_session.messages
  const transcript = (messages: Message[]) => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
    return render(<Transcript rows={projectMessages(messages)} live={null} assistantName="Assistant" mode="compact_worklog" renderUserMarkdown={false} autoFollow={false} sessionId="s" actions={{}} tts={false} truncated={false} loadedFrom={0} onLoadOlder={() => undefined} loadingOlder={false} emptyState={null} showJumpButtons={false} virtualizeLongTranscripts={false} />)
  }

  it('shows each server-marked row as a collapsed card, never a user bubble, and prose about compaction as prose', () => {
    const messages = fixture()
    const view = transcript(messages)
    const keyOf = (id: string) => projectMessages(messages).find((r) => r.message.message_id === id)!.key
    const order = [...view.container.querySelectorAll('[data-message-key]')].map((el) => `${el.getAttribute('data-role') ?? ''}:${el.getAttribute('data-message-key') ?? ''}`)
    expect(order).toEqual([
      `user:${keyOf('marker-prompt')}`, `assistant:${keyOf('marker-reply')}`,
      `marker:${keyOf('marker-compaction')}`, `marker:${keyOf('marker-task-list')}`,
      `user:${keyOf('marker-question')}`, `assistant:${keyOf('marker-prose')}`,
    ])
    const card = (id: string) => view.container.querySelector<HTMLDetailsElement>(`[data-message-key="${keyOf(id)}"] details`)!
    const compaction = card('marker-compaction')
    expect(compaction.open).toBe(false)
    // TAL-1566: a quiet line like a notice, not a bordered card.
    expect(compaction.className).not.toMatch(/\b(border|bg-|rounded)/)
    expect(compaction.className).toContain('text-muted')
    expect(compaction.querySelector('summary')).toHaveTextContent('Context compaction')
    fireEvent.click(compaction.querySelector('summary')!)
    expect(compaction.querySelector('.msg-body')?.textContent).toBe(messages.find((m) => m.message_id === 'marker-compaction')?.content)
    const tasks = card('marker-task-list')
    expect(tasks.querySelector('summary')).toHaveTextContent('Preserved task list')
    expect(tasks.querySelector('.msg-body')?.textContent).toBe('- [x] Draft the plan\n- [ ] Review the plan')
    expect(view.container.querySelector(`[data-message-key="${keyOf('marker-prose')}"]`)).toHaveTextContent('Context compaction is how the Agent')
  })

  it('keeps an assistant marker out of the turn around it', () => {
    const rows = groupAssistantTurns(projectMessages([
      { role: 'user', content: 'Go', _turn_id: 't' },
      { role: 'assistant', id: 1, content: 'One', _turn_id: 't' },
      { role: 'assistant', id: 2, content: '[context compaction] summary', _turn_id: 't', _marker_kind: 'context_compaction' },
      { role: 'assistant', id: 3, content: 'Two', _turn_id: 't' },
    ]))
    expect(rows.map((row) => [row.message._marker_kind ?? row.message.role, (row.assistantRows ?? []).length])).toEqual([['user', 0], ['assistant', 1], ['context_compaction', 0], ['assistant', 1]])
  })
})

describe('refused asks (TAL-2057)', () => {
  it('shows the ask the safety filter refused greyed under the server\'s notice, with no action and no reply', () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
    const example = (JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/web-session.json'), 'utf8')) as { content_refused_session: { messages: Message[] } }).content_refused_session.messages
    const view = render(<Transcript rows={projectMessages(example)} live={null} assistantName="Assistant" mode="compact_worklog" renderUserMarkdown={false} autoFollow={false} sessionId="s" actions={{ onEdit: vi.fn(), onRegenerate: vi.fn(), onBranch: vi.fn() }} tts={false} truncated={false} loadedFrom={0} onLoadOlder={() => undefined} loadingOlder={false} emptyState={null} showJumpButtons={false} virtualizeLongTranscripts={false} />)
    const keyOf = (id: string) => projectMessages(example).find((r) => r.message.message_id === id)?.key ?? `missing:${id}`
    const order = [...view.container.querySelectorAll('[data-message-key]')].map((el) => `${el.getAttribute('data-role') ?? ''}:${el.getAttribute('data-message-key') ?? ''}`)
    expect(order).toEqual([`user:${keyOf('refused-prompt')}`, `assistant:${keyOf('refused-reply')}`, `marker:${keyOf('refused-ask')}`])
    const refused = view.container.querySelector<HTMLElement>(`[data-message-key="${keyOf('refused-ask')}"]`)!
    const ask = example.find((m) => m.message_id === 'refused-ask')!
    expect(within(refused).getByRole('note')).toHaveAccessibleName(ask._refused_notice!)
    expect(refused.querySelector('.msg-body')).toHaveTextContent(ask.content as string)
    expect(within(refused).queryByRole('button')).toBeNull()
  })
})

describe('scheduled task runs (TAL-2638)', () => {
  it('opens with the job\'s own prompt and skills, not the Agent\'s cron instructions, and copies the stored prompt', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const example = (JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/web-session.json'), 'utf8')) as { scheduled_task_session: { messages: Message[] } }).scheduled_task_session.messages
    const view = render(<Transcript rows={projectMessages(example)} live={null} assistantName="Assistant" mode="compact_worklog" renderUserMarkdown={false} autoFollow={false} sessionId="s" actions={{ onEdit: vi.fn(), onRegenerate: vi.fn(), onBranch: vi.fn() }} tts={false} truncated={false} loadedFrom={0} onLoadOlder={() => undefined} loadingOlder={false} emptyState={null} showJumpButtons={false} virtualizeLongTranscripts={false} />)
    const task = view.container.querySelector<HTMLElement>('[data-role="marker"]')!
    expect(task).toHaveTextContent(/^Scheduled task with daily-brief and inbox-triage/)
    expect(within(task).getByRole('note')).toHaveAccessibleName('Scheduled task with daily-brief and inbox-triage')
    expect(task.querySelector('.msg-body')?.textContent).toBe('Summarize what changed in the repo since yesterday.\nList open pull requests.')
    expect(view.container).not.toHaveTextContent('scheduled cron job')
    fireEvent.click(within(task).getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(example[0]!.content))
  })
})

describe('Agent notices (TAL-815)', () => {
  it('renders a session closing notice without reply controls or a warning icon (TAL-937)', () => {
    const row = { index: 0, key: 'closing', message: { role: 'local_notice', content: 'bye', _notice_kind: 'session_finalize' as const } }
    const view = render(<NoticeRow row={row} />)
    expect(screen.getByRole('note')).toHaveTextContent('bye')
    expect(view.container.querySelector('[data-role="notice"]')).not.toBeNull()
    expect(view.container.querySelector('.text-warning')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  const fixture = (): Message[] => (JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/web-session.json'), 'utf8')) as { notice_session: { messages: Message[] } }).notice_session.messages

  it('shows a failed turn\'s boundary as a notice after the turn it closes, and nothing the server hides', () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
    const messages = fixture()
    const view = render(<Transcript rows={projectMessages(messages)} live={null} assistantName="Assistant" mode="compact_worklog" renderUserMarkdown={false} autoFollow={false} sessionId="s" actions={{}} tts={false} truncated={false} loadedFrom={0} onLoadOlder={() => undefined} loadingOlder={false} emptyState={null} showJumpButtons={false} virtualizeLongTranscripts={false} />)
    const keyOf = (id: string) => projectMessages(messages).find((r) => r.message.message_id === id)?.key ?? `missing:${id}`
    const order = [...view.container.querySelectorAll('[data-message-key]')].map((el) => `${el.getAttribute('data-role') ?? ''}:${el.getAttribute('data-message-key') ?? ''}`)
    expect(order).toEqual([`user:${keyOf('notice-prompt')}`, `assistant:${keyOf('notice-call')}`, `notice:${keyOf('notice-failed-turn')}`, `user:${keyOf('notice-deploy')}`, `user:${keyOf('notice-retry')}`])
    expect(screen.getByRole('note')).toHaveTextContent(messages.find((m) => m.message_id === 'notice-failed-turn')?.content as string)
    expect(view.container).not.toHaveTextContent('[System:')
  })

  it('keeps a notice out of the turn around it', () => {
    const rows = groupAssistantTurns(projectMessages([
      { role: 'user', content: 'Go', _turn_id: 't' },
      { role: 'assistant', id: 1, content: 'One', _turn_id: 't' },
      { role: 'assistant', id: 2, content: 'This turn did not complete.', _turn_id: 't', _notice_kind: 'failed_turn' },
    ]))
    expect(rows.map((row) => [row.message._notice_kind ?? row.message.role, (row.assistantRows ?? []).length])).toEqual([['user', 0], ['assistant', 1], ['failed_turn', 0]])
  })
})

describe('webhook and cron deliveries (TAL-816)', () => {
  const fixture = (): Message[] => (JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/web-session.json'), 'utf8')) as { delivery_session: { messages: Message[] } }).delivery_session.messages

  it('shows each mirrored delivery as a notice in its place, and only the user\'s own rows as their messages', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
    const messages = fixture()
    const view = render(<Transcript rows={projectMessages(messages)} live={null} assistantName="Assistant" mode="compact_worklog" renderUserMarkdown={false} autoFollow={false} sessionId="s" actions={{}} tts={false} truncated={false} loadedFrom={0} onLoadOlder={() => undefined} loadingOlder={false} emptyState={null} showJumpButtons={false} virtualizeLongTranscripts={false} />)
    const roles = [...view.container.querySelectorAll('[data-message-key]')].map((el) => el.getAttribute('data-role'))
    expect(roles).toEqual(['user', 'assistant', 'delivery', 'delivery', 'user', 'assistant'])
    const [webhook, cron] = screen.getAllByRole('note')
    expect(webhook).toHaveAccessibleName('Webhook “injury-report” delivered')
    expect(webhook).toHaveTextContent('Henderson OUT Wednesday (hamstring).')
    expect(cron).toHaveAccessibleName('Scheduled job “Morning Brief” delivered')
    // The raw text shows until the lazy renderer arrives (TAL-1693).
    await waitFor(() => { expect(cron).toHaveTextContent('Rain until noon.') }, { timeout: 5000 })
    expect(view.container).not.toHaveTextContent('[Webhook delivery:')
    expect(view.container).not.toHaveTextContent('[Cron delivery:')
  })
})

describe('server media references (TAL-186)', () => {
  const fixture = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/web-session.json'), 'utf8')) as { media_session: { messages: Message[] } }

  it('renders the shared media example as one document: images inline where they were, other media as tiles, code literal', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const rows = groupAssistantTurns(projectMessages(fixture.media_session.messages))
    const row = rows.find((r) => r.message.role === 'assistant')!
    const view = render(<AssistantMessageRow row={row} name="Assistant" mode="compact_worklog" actions={{}} tts={false} isLast />)
    const answer = view.container.querySelector('[data-final-answer="1"]')!
    const chart = './api/media?path=%2Ftalaria-contract%2Fout%2Fchart.png&session_id=contract-media-session'
    const images = await screen.findAllByRole('img', { name: /chart/i })
    expect(images.map((img) => img.getAttribute('src'))).toEqual([new URL(chart, document.baseURI).href, new URL(chart, document.baseURI).href])
    // The emphasis and the list survive around the image: nothing of the Markdown is left as stray text.
    const strong = screen.getByRole('img', { name: 'Chart' }).closest('[data-streamdown="strong"]')
    expect(strong?.textContent).toMatch(/^Before .* after$/)
    expect(answer.querySelectorAll('[data-streamdown="list-item"]')).toHaveLength(3)
    expect(answer.textContent).not.toContain('**')
    expect(answer.textContent).not.toContain('MEDIA:/talaria-contract/out/chart.png')
    expect(answer.querySelector('pre, code')?.textContent).toContain('MEDIA:/talaria-contract/out/secret.png')
    expect(screen.getByLabelText('narration.mp3').getAttribute('src')).toBe(new URL('./api/media?path=%2Ftalaria-contract%2Fout%2Fnarration.mp3&session_id=contract-media-session', document.baseURI).href)
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith(row.message.content)
  })
})


describe('canonical message reactions', () => {
  it('preserves each canonical reaction view when assistant messages share one turn', () => {
    const fixture = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../..', 'contracts/fixtures/web-reactions.json'), 'utf8')) as { message: Message }
    const earlier = { index: 1, key: 'earlier', message: { ...fixture.message, content: 'First canonical part', _turn_id: 'same-turn', reaction_view: { ...fixture.message.reaction_view!, row_id: 41 } } }
    const later = { index: 2, key: 'later', message: { ...fixture.message, content: 'Final canonical part', _turn_id: 'same-turn' } }
    const grouped = groupAssistantTurns([earlier, later])
    const onReact = vi.fn()
    render(<AssistantMessageRow row={grouped[0]!} name="Assistant" mode="compact_worklog" actions={{ onReact }} tts={false} isLast />)
    expect(screen.getAllByRole('button', { name: 'Remove 👍 reaction, 1' })).toHaveLength(2)
    const first = screen.getByRole('group', { name: 'Reactions for message 2' })
    const last = screen.getByRole('group', { name: 'Reactions for message 3' })
    fireEvent.click(within(first).getByRole('button', { name: 'Remove 👍 reaction, 1' }))
    expect(onReact).toHaveBeenLastCalledWith(earlier, earlier.message.reaction_view.actions[0])
    fireEvent.click(within(last).getByRole('button', { name: 'Remove 👍 reaction, 1' }))
    expect(onReact).toHaveBeenLastCalledWith(later, later.message.reaction_view!.actions[0])
  })

  it.each(['user', 'assistant'])('renders server counts and permitted actions on a %s row', async (role) => {
    const fixture = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../..', 'contracts/fixtures/web-reactions.json'), 'utf8')) as { message: Message }
    const row = { index: 0, key: 'reaction-row', message: { ...fixture.message, role } }
    const onReact = vi.fn()
    const actions = { onReact }
    if (role === 'user') render(<UserMessageRow row={row} renderMarkdown={false} sessionId="native" actions={actions} />)
    else render(<AssistantMessageRow row={row} name="Assistant" mode="compact_worklog" actions={actions} tts={false} isLast />)
    expect(screen.getByRole('button', { name: 'Remove 👍 reaction, 1' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'React with 🎉, 1' })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Remove 👍 reaction, 1' }))
    expect(onReact).toHaveBeenCalledWith(row, fixture.message.reaction_view!.actions[0])
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }))
    expect(await screen.findByRole('menuitem', { name: 'React with ❤️' })).toBeVisible()
    fireEvent.click(screen.getByRole('menuitem', { name: 'React with ❤️' }))
    expect(onReact).toHaveBeenLastCalledWith(row, fixture.message.reaction_view!.actions[2])
  })
})

describe('message context menu (TAL-1154)', () => {
  it('jumps from the menu to the question before the answer, and a pending message has no menu', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    const question = { index: 0, key: 'q', message: { role: 'user', content: 'Plan the release' } }
    const answer = { index: 1, key: 'a', message: { role: 'assistant', content: 'Here is the plan.' } }
    const view = render(<div>
      <UserMessageRow row={question} renderMarkdown={false} sessionId={undefined} actions={{}} />
      <AssistantMessageRow row={answer} name="Assistant" mode="compact_worklog" actions={{}} tts={false} isLast />
      <UserMessageRow row={{ ...question, key: 'p' }} renderMarkdown={false} sessionId={undefined} actions={{}} pending />
    </div>)
    fireEvent.contextMenu(screen.getByText('Here is the plan.'), { clientX: 10, clientY: 10 })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Jump to the start of this response' }))
    expect(scrollIntoView.mock.contexts).toEqual([view.container.querySelector('[data-role="user"]')])
    const pending = view.container.querySelector('[data-live-user="1"]')!
    expect(fireEvent.contextMenu(pending, { clientX: 10, clientY: 10 })).toBe(true)
  })
})
