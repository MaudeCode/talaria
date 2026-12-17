import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { CronJob, CronStoreHealth } from '@maudecode/talaria-web-contracts'
import { ApiError } from '../../schemas/common'
import { BootstrapContext } from '../../app/bootstrap'
import { DEFAULT_BOOTSTRAP } from '../../schemas/adapters/memory'

vi.mock(import('../../api/endpoints'), async (importOriginal) => ({
  ...(await importOriginal()),
  fetchCronBlueprints: vi.fn(), fillCronBlueprint: vi.fn(), fetchCrons: vi.fn(), fetchCronStatus: vi.fn(), fetchCronHistory: vi.fn(), fetchCronRun: vi.fn(), cronAction: vi.fn(),
  fetchCronContextSources: vi.fn(), fetchCronDeliveryOptions: vi.fn(), fetchCronScripts: vi.fn(), fetchSkills: vi.fn(), fetchProfiles: vi.fn(), fetchModels: vi.fn(),
}))
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { useTasksWorkbench } from './TasksPage'
import type { TasksTab } from '../../schemas/url'
import { teardownAll } from '../../stream/connection'
import { showToast } from '../toast/toast'
import { testQueryClient } from '../../test/fixtures'

vi.mock(import('../toast/toast'), async (importOriginal) => ({ ...(await importOriginal()), showToast: vi.fn() }))

// Persisted shape: cron.jobs.create_job record plus _cron_job_for_api projections
// (profile, toast_notifications, monitor, continuity) with every field set.
const full: CronJob = {
  id: 'ab12cd34ef56', name: 'Digest', prompt: 'Summarise the inbox', skills: ['inbox', 'summary'], model: 'gpt-5.6-sol', provider: 'openai-codex', model_option_id: '@openai-codex:gpt-5.6-sol',
  script: 'collect.sh', no_agent: false, monitor: 'https://example.com/status', continuity: true, context_from: ['self', 'feed0000feed'],
  schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' }, schedule_display: '0 9 * * *', schedule_input: '0 9 * * *', attention_hint: null, repeat: { times: null, completed: 4 },
  enabled: true, state: 'scheduled', next_run_at: '2026-09-18T09:00:00+02:00', last_run_at: '2026-09-17T09:00:00+02:00', last_status: 'ok',
  last_error: null, last_delivery_error: null, deliver: 'telegram', workdir: '/srv/digest', reasoning_effort: 'high', profile: 'work', notify_on_success: false, notify_on_failure: true, toast_notifications: false,
  derived_state: 'active', shown_state: 'active', diagnostics: '{"id": "ab12cd34ef56"}', needs_attention: false, resumable: false, last_failure: null, delivery_unconfirmed_platforms: [], timezone: null, catch_up: null, grace_minutes: null, can_stop: false, stopping: false, last_outcome: 'succeeded',
  wrap_response_supported: false, wrap_response: null, can_run_now: true, run_now_refusal: null,
}
const feed: CronJob = { ...full, id: 'feed0000feed', name: 'Feed', context_from: [], continuity: false, monitor: '', skills: [], reasoning_effort: null, model: null, provider: null, model_option_id: null, workdir: null }
const attention: CronJob = { ...feed, id: 'a77e0000a77e', name: 'Stuck', enabled: false, state: 'completed', next_run_at: null, last_error: "No module named 'croniter'", last_delivery_error: 'telegram: 401', derived_state: 'needs_attention', shown_state: 'needs_attention', diagnostics: '{"id": "a77e0000a77e", "state": "completed"}', needs_attention: true, resumable: true, attention_hint: 'croniter_missing' }
const foreign: CronJob = { ...feed, id: 'f0e1f0e1f0e1', name: 'Other profile job', read_only: true, owner_profile: 'personal', profile: 'personal' }

/** The route without the app shell: selection and tab are local state instead of `?job=` and `?tab=`. */
function Workbench() {
  const [selected, setSelected] = useState<string | null>(null)
  const [tab, setTab] = useState<TasksTab>('jobs')
  const main = useTasksWorkbench(selected, setSelected, tab, setTab)
  // The shell's right-panel slot: the run panel portals into it.
  return <><main data-testid="main">{main}</main><div id="rightpanelSlot" /></>
}

function cronList(jobs: CronJob[], unwritable_stores: CronStoreHealth[] = []): Awaited<ReturnType<typeof api.fetchCrons>> {
  // One Agent serves every store, so the list reports what its jobs report.
  return { jobs, active_profile: 'work', all_profiles: false, other_profile_count: 0, unwritable_stores, wrap_response_supported: jobs.some((job) => job.wrap_response_supported), reasoning_effort_options: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] }
}

let qc: QueryClient
/** The session's owner authority; a test of a non-owner sets it false. */
let canManageServer = true
function Page() {
  return <BootstrapContext.Provider value={{ ...DEFAULT_BOOTSTRAP, auth: { ...DEFAULT_BOOTSTRAP.auth, can_manage_server: canManageServer } }}>
    <QueryClientProvider client={qc}><Workbench /></QueryClientProvider>
  </BootstrapContext.Provider>
}
function renderPage(jobs: CronJob[], unwritable_stores: CronStoreHealth[] = []) {
  vi.mocked(api.fetchCrons).mockResolvedValue(cronList(jobs, unwritable_stores))
  qc = testQueryClient()
  return render(<Page />)
}

async function openJob(name: string, jobs: CronJob[] = [full, feed]) {
  renderPage(jobs)
  return selectJob(name)
}

const back = () => userEvent.click(screen.getByRole('button', { name: /^back$/i }))

/** Opens a job from the list, leaving the detail on screen for its list first. */
async function selectJob(name: string) {
  if (screen.queryByRole('button', { name: /^back$/i })) await back()
  await userEvent.click(await within(screen.getByTestId('main')).findByRole('button', { name: new RegExp(name) }))
  await screen.findByTestId('cron-detail')
  return within(screen.getByTestId('main'))
}

const runs = Array.from({ length: 50 }, (_, i) => ({ filename: `2026-09-${String(17 - (i % 17)).padStart(2, '0')}_09-00-${String(i).padStart(2, '0')}.md`, size: 1200 + i, modified: 1_789_600_000 - i * 3600, usage: { input_tokens: 1000 + i, output_tokens: 50 } }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

describe('TasksPage', () => {
  beforeEach(() => {
    canManageServer = true
    // jsdom has no matchMedia; a task's run history asks whether the shell has a right panel.
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }))
    vi.mocked(api.fetchCronContextSources).mockImplementation((input) => Promise.resolve({ profile: input.profile || 'work', sources: [{ job_id: feed.id!, label: 'Feed', selectable: true }] }))
    vi.mocked(api.fetchCronBlueprints).mockResolvedValue({ blueprints: [] })
    vi.mocked(api.fetchCronStatus).mockResolvedValue({ running: {} })
    vi.mocked(api.fetchCronHistory).mockResolvedValue({ job_id: 'x', runs, total: 73, offset: 0 })
    vi.mocked(api.fetchCronRun).mockReset().mockResolvedValue({ content: '# Cron run\n**Model:** front-matter-model\n\n## Response\n# Not markdown\n| literal |', snippet: 'literal', response: '# Not markdown\n| literal |', usage: { input_tokens: 1000, output_tokens: 50 } })
    vi.mocked(api.cronAction).mockReset().mockResolvedValue({ ok: true, job: full })
    vi.mocked(api.fetchCronDeliveryOptions).mockResolvedValue({ platforms: [{ value: 'local', label: 'Local' }, { value: 'telegram', label: 'Telegram' }] })
    vi.mocked(api.fetchSkills).mockResolvedValue({ skills: [{ name: 'inbox' }], total: 1, categories: [], profile: 'default' })
    vi.mocked(api.fetchProfiles).mockResolvedValue({ profiles: [{ name: 'work' }, { name: 'personal' }], active: 'work' })
    vi.mocked(api.fetchModels).mockResolvedValue({ groups: [{ provider: 'OpenAI Codex', provider_id: 'openai-codex', models: [{ id: '@openai-codex:gpt-5.6-sol', provider_id: 'openai-codex', bare_id: 'gpt-5.6-sol' }, { id: '@openai-codex:gpt-6-astra', provider_id: 'openai-codex', bare_id: 'gpt-6-astra' }] }] })
  })

  it('shows a pause in the detail at once, keeping controls usable and history in place', async () => {
    const held = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    vi.mocked(api.cronAction).mockImplementation(() => held.promise)
    const detail = await openJob('Digest')
    const history = detail.getByRole('region', { name: /^runs$/i })
    await userEvent.click(within(history).getAllByRole('cell')[4]!)
    const picked = runs[1]!.filename
    await waitFor(() => expect(api.fetchCronRun).toHaveBeenLastCalledWith(full.id, picked))
    await userEvent.click(detail.getByRole('button', { name: /^pause$/i }))
    expect(screen.getByTestId('cron-detail')).toHaveAttribute('data-state', 'paused')
    expect(detail.getByRole('button', { name: /^resume$/i })).toBeEnabled()
    expect(screen.queryByText(/Pending/)).toBeNull()
    vi.mocked(api.fetchCrons).mockResolvedValue(cronList([{ ...full, derived_state: 'paused', shown_state: 'paused', resumable: true }, feed]))
    await act(async () => { held.resolve({ ok: true }); await held.promise })
    await waitFor(() => expect(api.fetchCrons).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('cron-detail')).toHaveAttribute('data-state', 'paused')
    expect(api.fetchCronRun).toHaveBeenLastCalledWith(full.id, picked)
    expect(document.documentElement.dataset.workspacePanel).toBe('open')
  })

  it('renders the job marker from the server without changing the selected output on refresh', async () => {
    const completion = { execution_id: 'run-a', notification_id: '00000000-0000-4000-8000-000000000111', completed_at: 1_789_600_000, outcome: 'succeeded' as const, unread: true }
    const digest = { ...full, latest_completion: completion, has_unread_completion: true, completion_notifications: [completion] }
    renderPage([digest, feed])
    const listRow = await screen.findByRole('button', { name: /Digest.*Unread completion/ })
    await userEvent.click(listRow)
    const history = await screen.findByRole('region', { name: /^runs$/i })
    const output = within(history).getByTitle(runs[1]!.filename)
    await userEvent.click(output)
    await screen.findByTestId('cron-run-output')
    const next = { ...completion, execution_id: 'run-b', notification_id: '00000000-0000-4000-8000-000000000222' }
    act(() => {
      qc.setQueryData(keys.crons.list(false), cronList([{ ...digest, latest_completion: next, completion_notifications: [next, completion] }, feed]))
    })
    await waitFor(() => { expect(within(history).getAllByRole('button', { name: 'Mark run read' })).toHaveLength(2) })
    expect(within(history).getByTitle(runs[1]!.filename)).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('cron-run-output')).toHaveTextContent('Not markdown')

    await userEvent.click(screen.getByRole('button', { name: /^Edit$/ }))
    const name = within(await screen.findByRole('form', { name: /edit job/i })).getByLabelText('Name', { exact: true })
    fireEvent.change(name, { target: { value: 'Unfinished draft' } })
    vi.mocked(api.fetchCrons).mockResolvedValueOnce(cronList([{ ...digest, name: 'Refreshed digest', latest_completion: next, completion_notifications: [next] }, feed]))
    await act(async () => { await qc.refetchQueries({ queryKey: keys.crons.list(false) }) })
    expect(screen.getByLabelText('Name', { exact: true })).toHaveValue('Unfinished draft')
  })

  it('keeps independent pause/resume writes over stale polls', async () => {
    const pause = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    const resume = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    const oldList = deferred<Awaited<ReturnType<typeof api.fetchCrons>>>()
    const paused: CronJob = { ...feed, derived_state: 'paused', shown_state: 'paused', resumable: true }
    vi.mocked(api.cronAction).mockImplementation((action) => action === 'pause' ? pause.promise : resume.promise)
    const detail = await openJob('Digest', [full, paused])
    vi.mocked(api.fetchCrons).mockImplementationOnce(() => oldList.promise)
    let stale!: Promise<void>
    act(() => { stale = qc.invalidateQueries({ queryKey: keys.crons.all }) })
    await userEvent.click(detail.getByRole('button', { name: /^pause$/i }))
    await selectJob('Feed')
    await userEvent.click(detail.getByRole('button', { name: /^resume$/i }))
    await back()
    const list = within(screen.getByTestId('main'))
    expect(list.getByRole('button', { name: /Digest/ })).toHaveAttribute('data-state', 'paused')
    expect(list.getByRole('button', { name: /Feed/ })).toHaveAttribute('data-state', 'active')
    await act(async () => { oldList.resolve(cronList([full, paused])); await stale })
    expect(list.getByRole('button', { name: /Digest/ })).toHaveAttribute('data-state', 'paused')
    expect(list.getByRole('button', { name: /Feed/ })).toHaveAttribute('data-state', 'active')
    vi.mocked(api.fetchCrons).mockResolvedValue(cronList([{ ...full, derived_state: 'paused', shown_state: 'paused', resumable: true }, { ...feed, derived_state: 'active', shown_state: 'active', resumable: false }]))
    await act(async () => { pause.resolve({ ok: true }); resume.resolve({ ok: true }); await Promise.all([pause.promise, resume.promise]) })
    await waitFor(() => expect(list.getByRole('button', { name: /Feed/ })).toHaveAttribute('data-state', 'active'))
    expect(list.getByRole('button', { name: /Digest/ })).toHaveAttribute('data-state', 'paused')
  })

  it('offers Stop only when the server says so, shows stopping at once and rolls back on a refusal (TAL-1819)', async () => {
    const held = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    vi.mocked(api.cronAction).mockImplementation(() => held.promise)
    const live: CronJob = { ...full, running: true, shown_state: 'running', can_stop: true }
    const detail = await openJob('Feed', [live, { ...feed, running: true, shown_state: 'running' }])
    expect(detail.queryByRole('button', { name: /^stop$/i })).toBeNull()
    await selectJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^stop$/i }))
    expect(screen.getByTestId('cron-detail')).toHaveAttribute('data-state', 'stopping')
    expect(detail.queryByRole('button', { name: /^stop$/i })).toBeNull()
    expect(api.cronAction).toHaveBeenCalledWith('stop', { job_id: full.id })
    act(() => { held.resolve({ ok: false, error: 'This Hermes Agent can\'t stop a running task' }) })
    await waitFor(() => expect(screen.getByTestId('cron-detail')).toHaveAttribute('data-state', 'running'))
    expect(detail.getByRole('button', { name: /^stop$/i })).toBeEnabled()
    expect(showToast).toHaveBeenCalledWith('This Hermes Agent can\'t stop a running task', 4000, 'error')
  })

  it('polls an accepted Stop every few seconds until the server settles the run as stopped (TAL-1819)', async () => {
    const live: CronJob = { ...full, running: true, shown_state: 'running', can_stop: true }
    const detail = await openJob('Digest', [live])
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      vi.mocked(api.fetchCrons).mockResolvedValue(cronList([{ ...live, can_stop: false, stopping: true, shown_state: 'stopping' }]))
      vi.mocked(api.cronAction).mockResolvedValue({ ok: true, job_id: full.id!, status: 'stopping' })
      const reads = vi.mocked(api.fetchCrons).mock.calls.length
      fireEvent.click(detail.getByRole('button', { name: /^stop$/i }))
      await waitFor(() => expect(showToast).toHaveBeenCalledWith('Stopping job'))
      await waitFor(() => expect(api.fetchCrons).toHaveBeenCalledTimes(reads + 1))
      expect(screen.getByTestId('cron-detail')).toHaveAttribute('data-state', 'stopping')
      vi.mocked(api.fetchCrons).mockResolvedValue(cronList([{ ...live, running: false, shown_state: 'active', can_stop: false, stopping: false, last_status: 'cancelled', last_outcome: 'cancelled' }]))
      await act(() => vi.advanceTimersByTimeAsync(3_000))
      await waitFor(() => expect(screen.getByTestId('cron-detail')).toHaveAttribute('data-state', 'active'))
      expect(detail.getByText('· stopped')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('says so when the job had already stopped by the time Stop reached the server', async () => {
    const detail = await openJob('Digest', [{ ...full, running: true, shown_state: 'running', can_stop: true }])
    vi.mocked(api.cronAction).mockResolvedValue({ ok: true, job_id: full.id!, status: 'not_running' })
    await userEvent.click(detail.getByRole('button', { name: /^stop$/i }))
    await waitFor(() => expect(showToast).toHaveBeenCalledWith("Job isn't running"))
    expect(showToast).not.toHaveBeenCalledWith('Stopping job')
  })

  it('removes a deleted job at once after confirmation; Cancel changes nothing; a refusal brings it back', async () => {
    const held = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    vi.mocked(api.cronAction).mockImplementation(() => held.promise)
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^delete$/i }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: /^cancel$/i }))
    expect(api.cronAction).not.toHaveBeenCalled()
    expect(screen.getByTestId('cron-detail')).toBeInTheDocument()
    await userEvent.click(detail.getByRole('button', { name: /^delete$/i }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: /^delete$/i }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    const list = within(screen.getByTestId('main'))
    expect(list.queryByRole('button', { name: /Digest/ })).toBeNull()
    expect(screen.queryByTestId('cron-detail')).toBeNull()
    expect(list.getByRole('button', { name: /Feed/ })).toBeEnabled()
    act(() => { held.resolve({ ok: false, error: 'Delete refused' }) })
    await waitFor(() => expect(list.getByRole('button', { name: /Digest/ })).toBeInTheDocument())
    expect(showToast).toHaveBeenCalledWith('Delete refused', 4000, 'error')
  })

  it('keeps an unknown-outcome delete hidden until a later read decides, without resending', async () => {
    const held = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    vi.mocked(api.cronAction).mockImplementation(() => held.promise)
    await openJob('Digest')
    const list = within(screen.getByTestId('main'))
    await userEvent.click(within(screen.getByTestId('main')).getByRole('button', { name: /^delete$/i }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: /^delete$/i }))
    vi.mocked(api.fetchCronStatus).mockRejectedValue(new Error('Offline'))
    act(() => { held.reject(new ApiError({ kind: 'network', path: '/x', message: 'Unknown result' })) })
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Unknown result', 4000, 'error'))
    expect(list.queryByRole('button', { name: /Digest/ })).toBeNull()
    vi.mocked(api.fetchCronStatus).mockResolvedValue({ running: {} })
    vi.mocked(api.fetchCrons).mockResolvedValue(cronList([full, feed]))
    await act(async () => { await qc.invalidateQueries({ queryKey: keys.crons.all }) })
    await waitFor(() => expect(list.getByRole('button', { name: /Digest/ })).toBeInTheDocument())
    expect(api.cronAction).toHaveBeenCalledTimes(1)
  })

  it('fences an old profile completion from a replacement job write and notifications', async () => {
    const old = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    const replacement = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    vi.mocked(api.cronAction).mockImplementationOnce(() => old.promise).mockImplementationOnce(() => replacement.promise)
    const mounted = renderPage([full, feed])
    const detail = await selectJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^pause$/i }))
    act(() => { teardownAll(); qc.clear() })
    // Bootstrap refresh renders the new profile over the cleared query cache.
    mounted.rerender(<Page />)
    await waitFor(() => expect(screen.getByTestId('cron-detail')).toHaveAttribute('data-state', 'active'))
    await userEvent.click(detail.getByRole('button', { name: /^pause$/i }))
    vi.mocked(showToast).mockClear()
    await act(async () => { old.resolve({ ok: true }); await old.promise })
    expect(showToast).not.toHaveBeenCalled()
    expect(screen.getByTestId('cron-detail')).toHaveAttribute('data-state', 'paused')
    vi.mocked(api.fetchCrons).mockResolvedValue(cronList([{ ...full, derived_state: 'paused', shown_state: 'paused', resumable: true }, feed]))
    await act(async () => { replacement.resolve({ ok: true }); await replacement.promise })
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Job paused'))
  })

  it.each([
    { reply: { ok: true, status: 'running' }, message: 'Job triggered' },
    { reply: { ok: false, status: 'already_running', elapsed: 12 }, message: 'Job is already running' },
  ])('reports only the server’s $reply.status outcome for Run now', async ({ reply, message }) => {
    vi.mocked(api.cronAction).mockResolvedValue({ ...reply, job_id: full.id! })
    const detail = await openJob('Digest')
    vi.mocked(showToast).mockClear()
    await userEvent.click(detail.getByRole('button', { name: /^run now$/i }))
    await waitFor(() => expect(showToast).toHaveBeenCalledExactlyOnceWith(message))
    expect(api.cronAction).toHaveBeenCalledTimes(1)
  })

  it('keeps Run now busy on its button only, without inventing execution', async () => {
    const held = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    vi.mocked(api.cronAction).mockImplementation(() => held.promise)
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^run now$/i }))
    expect(detail.getByRole('button', { name: /^run now$/i })).toBeDisabled()
    expect(detail.getByRole('button', { name: /^pause$/i })).toBeEnabled()
    expect(detail.queryByRole('status')).toBeNull()
    expect(screen.getByTestId('cron-detail')).toHaveAttribute('data-state', 'active')
    await act(async () => { held.resolve({ ok: true }); await held.promise })
    await waitFor(() => expect(detail.getByRole('button', { name: /^run now$/i })).toBeEnabled())
  })

  it('keeps each job\'s Run now busy until its own request settles, never sending a second run', async () => {
    vi.mocked(api.cronAction).mockImplementation(() => new Promise(() => undefined))
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^run now$/i }))
    await selectJob('Feed')
    await userEvent.click(detail.getByRole('button', { name: /^run now$/i }))
    await selectJob('Digest')
    expect(detail.getByRole('button', { name: /^run now$/i })).toBeDisabled()
    fireEvent.click(detail.getByRole('button', { name: /^run now$/i }))
    expect(vi.mocked(api.cronAction).mock.calls.filter(([action]) => action === 'run')).toHaveLength(2)
  })

  it('discards delete confirmation when the owning profile is replaced', async () => {
    const mounted = renderPage([full, feed])
    const detail = await selectJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^delete$/i }))
    expect(screen.getByRole('alertdialog')).toBeVisible()
    act(() => { teardownAll(); qc.clear() })
    mounted.rerender(<Page />)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(api.cronAction).not.toHaveBeenCalled()
  })

  it.each(['pause', 'delete'] as const)('rejects a stale %s event before the replacement profile renders', async (action) => {
    const detail = await openJob('Digest')
    let button = detail.getByRole('button', { name: new RegExp(`^${action}$`, 'i') })
    if (action === 'delete') {
      await userEvent.click(button)
      button = within(screen.getByRole('alertdialog')).getByRole('button', { name: /^delete$/i })
    }
    vi.mocked(showToast).mockClear()
    await act(async () => {
      teardownAll()
      qc.clear()
      fireEvent.click(button)
      await Promise.resolve()
    })
    expect(api.cronAction).not.toHaveBeenCalled()
    expect(showToast).not.toHaveBeenCalled()
  })

  it.each([false, true])('clears confirmed deletion without replacing a newer selection: %s', async (pickAnother) => {
    const held = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    vi.mocked(api.cronAction).mockImplementation(() => held.promise)
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^delete$/i }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: /^delete$/i }))
    if (pickAnother) await selectJob('Feed')
    vi.mocked(api.fetchCrons).mockResolvedValue(cronList([feed]))
    await act(async () => { held.resolve({ ok: true }); await held.promise })
    await waitFor(() => expect(within(screen.getByTestId('main')).queryByRole('button', { name: /Digest/ })).toBeNull())
    if (pickAnother) expect(detail.getByRole('heading', { level: 1 })).toHaveTextContent('Feed')
    else expect(detail.getByRole('button', { name: /Feed/ })).toBeVisible()
    expect(detail.queryByText(/this task no longer exists/i)).toBeNull()
  })

  it('keeps the script path explanation behind the section help button', async () => {
    const scriptOnly: CronJob = { ...feed, id: 'script0only', name: 'Script only', no_agent: true, prompt: '' }
    const main = await openJob('Script only', [scriptOnly])
    expect(main.getAllByText('collect.sh', { selector: 'code' })).not.toHaveLength(0)
    expect(screen.queryByText(/Resolved under ~\/\.hermes\/scripts\//)).not.toBeInTheDocument()
    await userEvent.click(main.getByRole('button', { name: 'About Prompt' }))
    expect(await screen.findByText(/Resolved under ~\/\.hermes\/scripts\//)).toBeVisible()
  })

  it('lets an unavailable selected context source be removed without offering it again', async () => {
    vi.mocked(api.fetchCronContextSources).mockImplementation((input) => Promise.resolve({ profile: 'work', sources: (input.selected_refs ?? []).includes(feed.id!) ? [{ job_id: feed.id!, label: 'Feed', selectable: false }] : [] }))
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
    const form = await screen.findByRole('form', { name: /edit job/i })
    const choice = await within(form).findByRole('checkbox', { name: /Feed/ })
    expect(choice).toBeChecked()
    expect(choice).toBeEnabled()
    await userEvent.click(choice)
    await waitFor(() => expect(within(form).queryByRole('checkbox', { name: /Feed/ })).not.toBeInTheDocument())
  })

  it('round-trips every stored field when only the name changes', async () => {
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
    const dialog = await screen.findByRole('form', { name: /edit job/i })
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: /model override/i })).toHaveTextContent('@openai-codex:gpt-5.6-sol'))
    // TAL-2634: an Agent that never reads a task's own wrapping gets no control and no field.
    expect(within(dialog).queryByRole('combobox', { name: /^wrap output$/i })).toBeNull()
    const name = within(dialog).getByLabelText(/^name$/i)
    await userEvent.clear(name)
    await userEvent.type(name, 'Digest v2')
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }))
    await waitFor(() => expect(api.cronAction).toHaveBeenCalledTimes(1))
    expect(api.cronAction).toHaveBeenCalledWith('update', {
      job_id: 'ab12cd34ef56', name: 'Digest v2', schedule: '0 9 * * *', prompt: 'Summarise the inbox', script: 'collect.sh', no_agent: false,
      deliver: 'telegram', profile: 'work', notify_on_success: false, notify_on_failure: true, toast_notifications: false, monitor: 'https://example.com/status', continuity: true,
      context_from: ['feed0000feed'], reasoning_effort: 'high', model: 'gpt-5.6-sol', provider: 'openai-codex', timezone: null, catch_up: null, grace_minutes: null,
    })
  })

  it('leaves the owner-only script fields out of the editor and the save for a session without owner authority (TAL-2201)', async () => {
    canManageServer = false
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
    const dialog = await screen.findByRole('form', { name: /edit job/i })
    expect(within(dialog).queryByRole('textbox', { name: /^script path/i })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('switch', { name: /script-only job/i })).not.toBeInTheDocument()
    const name = within(dialog).getByLabelText(/^name$/i)
    await userEvent.clear(name)
    await userEvent.type(name, 'Digest v2')
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }))
    await waitFor(() => expect(api.cronAction).toHaveBeenCalledTimes(1))
    const body = vi.mocked(api.cronAction).mock.calls[0]![1]
    expect(body).toMatchObject({ job_id: 'ab12cd34ef56', name: 'Digest v2', prompt: 'Summarise the inbox' })
    expect(body).not.toHaveProperty('script')
    expect(body).not.toHaveProperty('no_agent')
  })

  it('closes the editor on save and shows the edited job at once; a refusal restores it with the error', async () => {
    const held = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    vi.mocked(api.cronAction).mockImplementation(() => held.promise)
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
    const form = await screen.findByRole('form', { name: /edit job/i })
    const name = within(form).getByLabelText(/^name$/i)
    await userEvent.clear(name)
    await userEvent.type(name, 'Digest v2')
    await userEvent.click(within(form).getByRole('button', { name: /^save$/i }))
    expect(screen.queryByRole('form', { name: /edit job/i })).toBeNull()
    expect(detail.getByRole('heading', { level: 1 })).toHaveTextContent('Digest v2')
    act(() => { held.resolve({ ok: false, error: 'Schedule refused' }) })
    await waitFor(() => expect(detail.getByRole('heading', { level: 1 })).not.toHaveTextContent('Digest v2'))
    expect(detail.getByRole('heading', { level: 1 })).toHaveTextContent('Digest')
    expect(showToast).toHaveBeenCalledWith('Schedule refused', 4000, 'error')
  })

  it('shows a pinned zone and policy at once after Save and rolls them back on the Agent refusal (TAL-1820)', async () => {
    const held = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    vi.mocked(api.cronAction).mockImplementation(() => held.promise)
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
    const form = within(await screen.findByRole('form', { name: /edit job/i }))
    await userEvent.type(form.getByLabelText(/^time zone$/i), 'Mars/Olympus')
    await userEvent.click(form.getByRole('combobox', { name: /^missed runs$/i }))
    await userEvent.click(await screen.findByRole('option', { name: /^skip$/i }))
    await userEvent.type(form.getByLabelText(/^grace \(minutes\)$/i), '0')
    await userEvent.click(form.getByRole('button', { name: /^save$/i }))
    expect(api.cronAction).toHaveBeenCalledWith('update', expect.objectContaining({ timezone: 'Mars/Olympus', catch_up: false, grace_minutes: 0 }))
    expect(detail.getByText('0 9 * * * (Mars/Olympus)')).toBeInTheDocument()
    expect(detail.getByText('0')).toBeInTheDocument()
    act(() => { held.resolve({ ok: false, error: "Unknown timezone 'Mars/Olympus'" }) })
    await waitFor(() => expect(detail.getByText('0 9 * * *')).toBeInTheDocument())
    expect(detail.queryByText('0')).toBeNull()
    expect(showToast).toHaveBeenCalledWith("Unknown timezone 'Mars/Olympus'", 4000, 'error')
  })

  it('shows a task wrap override at once after Save and rolls it back on a refusal (TAL-2634)', async () => {
    const held = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    vi.mocked(api.cronAction).mockImplementation(() => held.promise)
    const detail = await openJob('Digest', [{ ...full, wrap_response_supported: true }, feed])
    await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
    const form = within(await screen.findByRole('form', { name: /edit job/i }))
    await userEvent.click(form.getByRole('combobox', { name: /^wrap output$/i }))
    await userEvent.click(await screen.findByRole('option', { name: /^send as written$/i }))
    await userEvent.click(form.getByRole('button', { name: /^save$/i }))
    expect(api.cronAction).toHaveBeenCalledWith('update', expect.objectContaining({ wrap_response: false }))
    expect(detail.getByText('Send as written')).toBeInTheDocument()
    act(() => { held.resolve({ ok: false, error: 'wrap_response refused' }) })
    await waitFor(() => expect(detail.queryByText('Send as written')).toBeNull())
    expect(showToast).toHaveBeenCalledWith('wrap_response refused', 4000, 'error')
  })

  it("offers a new task the wrap override when the list says the Agent reads it (TAL-2634)", async () => {
    renderPage([{ ...full, wrap_response_supported: true }])
    await userEvent.click(await within(screen.getByTestId('main')).findByRole('button', { name: /new job/i }))
    expect(within(await screen.findByRole('form', { name: /new job/i })).getByRole('combobox', { name: /^wrap output$/i })).toHaveTextContent('Default')
  })

  it('sends an explicit clear for a pinned zone and shows the bare schedule at once (TAL-1820)', async () => {
    vi.mocked(api.cronAction).mockImplementation(() => new Promise(() => undefined))
    const pinned: CronJob = { ...full, timezone: 'Asia/Tokyo', catch_up: true, grace_minutes: 30, schedule_display: '0 9 * * * (Asia/Tokyo)' }
    const detail = await openJob('Digest', [pinned, feed])
    await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
    const form = within(await screen.findByRole('form', { name: /edit job/i }))
    await userEvent.clear(form.getByLabelText(/^time zone$/i))
    await userEvent.clear(form.getByLabelText(/^grace \(minutes\)$/i))
    await userEvent.click(form.getByRole('button', { name: /^save$/i }))
    expect(api.cronAction).toHaveBeenCalledWith('update', expect.objectContaining({ timezone: null, catch_up: true, grace_minutes: null }))
    expect(detail.getByText('0 9 * * *')).toBeInTheDocument()
  })

  it('shows a created job at once and opens the server job once it answers', async () => {
    const held = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    vi.mocked(api.cronAction).mockImplementation(() => held.promise)
    renderPage([full])
    await userEvent.click(await within(screen.getByTestId('main')).findByRole('button', { name: /new job/i }))
    const form = await screen.findByRole('form', { name: /new job/i })
    await userEvent.type(within(form).getByLabelText(/^name$/i), 'Weekly report')
    await userEvent.type(within(form).getByLabelText(/^schedule$/i), '0 8 * * 1')
    await userEvent.type(within(form).getByLabelText(/^prompt$/i), 'Write the report')
    await userEvent.click(within(form).getByRole('button', { name: /^save$/i }))
    expect(screen.queryByRole('form', { name: /new job/i })).toBeNull()
    const list = within(screen.getByTestId('main'))
    expect(list.getByRole('button', { name: /Weekly report/ })).toBeInTheDocument()
    const created: CronJob = { ...feed, id: 'week0000week', name: 'Weekly report', schedule_display: '0 8 * * 1' }
    vi.mocked(api.fetchCrons).mockResolvedValue(cronList([full, created]))
    await act(async () => { held.resolve({ ok: true, job: created }); await held.promise })
    await waitFor(() => expect(screen.getByTestId('cron-detail')).toBeInTheDocument())
    await back()
    expect(list.getAllByRole('button', { name: /Weekly report/ })).toHaveLength(1)
  })

  /** Fills a new task and presses Save paused, leaving the server's answer to `reply`. */
  async function savePaused(reply: Promise<Awaited<ReturnType<typeof api.cronAction>>>) {
    vi.mocked(api.cronAction).mockImplementation(() => reply)
    renderPage([full])
    await userEvent.click(await within(screen.getByTestId('main')).findByRole('button', { name: /new job/i }))
    const form = await screen.findByRole('form', { name: /new job/i })
    await userEvent.type(within(form).getByLabelText(/^name$/i), 'Weekly report')
    await userEvent.type(within(form).getByLabelText(/^schedule$/i), '0 8 * * 1')
    await userEvent.type(within(form).getByLabelText(/^prompt$/i), 'Write the report')
    await userEvent.click(within(form).getByRole('button', { name: /^save paused$/i }))
    expect(api.cronAction).toHaveBeenCalledWith('create', expect.objectContaining({ paused: true }))
    return within(screen.getByTestId('main'))
  }

  it('shows a task saved paused as paused at once and removes it on a refusal (TAL-3241)', async () => {
    const held = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    const list = await savePaused(held.promise)
    expect(list.getByRole('button', { name: /Weekly report/ })).toHaveAttribute('data-state', 'paused')
    await act(async () => { held.reject(new ApiError({ kind: 'http', status: 400, path: '/api/crons/create', message: 'refused' })); await held.promise.catch(() => undefined) })
    await waitFor(() => expect(list.queryByRole('button', { name: /Weekly report/ })).toBeNull())
  })

  it('opens a task saved paused in the server\'s paused state, offering Resume (TAL-3241)', async () => {
    const created: CronJob = { ...feed, id: 'week0000week', name: 'Weekly report', enabled: false, state: 'paused', derived_state: 'paused', shown_state: 'paused', resumable: true, can_run_now: false, run_now_refusal: 'paused' }
    const held = deferred<Awaited<ReturnType<typeof api.cronAction>>>()
    await savePaused(held.promise)
    vi.mocked(api.fetchCrons).mockResolvedValue(cronList([full, created]))
    await act(async () => { held.resolve({ ok: true, job: created }); await held.promise })
    await waitFor(() => expect(screen.getByTestId('cron-detail')).toHaveAttribute('data-state', 'paused'))
    expect(within(screen.getByTestId('main')).getByRole('button', { name: /^resume$/i })).toBeEnabled()
  })

  it('shows a changed model in the task at once after Save (TAL-1383)', async () => {
    vi.mocked(api.cronAction).mockImplementation(() => new Promise(() => undefined))
    vi.mocked(api.fetchModels).mockResolvedValue({ groups: [{ provider: 'OpenAI Codex', provider_id: 'openai-codex', models: [{ id: '@openai-codex:gpt-5.6-sol', label: 'Sol', provider_id: 'openai-codex', bare_id: 'gpt-5.6-sol' }, { id: '@openai-codex:gpt-6-astra', label: 'Astra', provider_id: 'openai-codex', bare_id: 'gpt-6-astra' }] }] })
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
    const form = within(await screen.findByRole('form', { name: /edit job/i }))
    await userEvent.click(form.getByRole('combobox', { name: /model override/i }))
    await userEvent.click(await screen.findByRole('option', { name: 'Astra' }))
    await userEvent.click(form.getByRole('button', { name: /^save$/i }))
    expect(await screen.findByText('openai-codex/gpt-6-astra')).toBeInTheDocument()
  })

  it('ticks the server-paired entry for each stored pair and saves a picked colon-bearing id with its own provider (TAL-301)', async () => {
    const entry = (id: string, label: string, provider_id: string, bare_id: string) => ({ id, label, provider_id, bare_id })
    vi.mocked(api.fetchModels).mockResolvedValue({
      default_model: '@custom:localhost:8080:m', default_provider_id: 'custom:localhost:8080', default_bare_id: 'm',
      groups: [
        { provider: 'Anthropic', provider_id: 'anthropic', models: [entry('claude-opus-4.7', 'Claude Opus 4.7', 'anthropic', 'claude-opus-4.7'), entry('@custom:localhost:8080:m', 'Local M', 'custom:localhost:8080', 'm')] },
        { provider: 'Gemini', provider_id: 'gemini', models: [entry('@gemini:gemini-2.5-flash', 'Flash via Gemini', 'gemini', 'gemini-2.5-flash')] },
        { provider: 'Google', provider_id: 'google', models: [entry('@google:gemini-2.5-flash', 'Flash via Google', 'google', 'gemini-2.5-flash')] },
        { provider: 'Ollama', provider_id: 'ollama', models: [entry('@ollama:llama3:8b', 'Llama3 8B', 'ollama', 'llama3:8b')] },
      ],
    })
    const cases: [string, string, string, string][] = [['m', 'custom:localhost:8080', '@custom:localhost:8080:m', 'Local M'], ['gemini-2.5-flash', 'gemini', '@gemini:gemini-2.5-flash', 'Flash via Gemini'], ['gemini-2.5-flash', 'google', '@google:gemini-2.5-flash', 'Flash via Google'], ['llama3:8b', 'ollama', '@ollama:llama3:8b', 'Llama3 8B']]
    let form: HTMLElement | null = null
    for (const [model, provider, optionId, label] of cases) {
      cleanup()
      const detail = await openJob('Digest', [{ ...full, model, provider, model_option_id: optionId }, feed])
      await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
      form = await screen.findByRole('form', { name: /edit job/i })
      await waitFor(() => expect(within(form!).getByRole('combobox', { name: /model override/i })).toHaveTextContent(label))
    }
    const dialog = within(form!)
    await userEvent.click(dialog.getByRole('combobox', { name: /model override/i }))
    await userEvent.click(await screen.findByRole('option', { name: 'Local M' }))
    await userEvent.click(dialog.getByRole('button', { name: /^save$/i }))
    await waitFor(() => expect(api.cronAction).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.cronAction).mock.calls[0]![1]).toMatchObject({ model: '@custom:localhost:8080:m', provider: 'custom:localhost:8080' })
  })

  it('shows the server schedule text and prefills the editor with the value the scheduler accepts back (TAL-298)', async () => {
    const runAt = '2026-10-05T09:00:00+02:00'
    const once: CronJob = { ...feed, id: '0nce0000once', name: 'Once', schedule: { kind: 'once', run_at: runAt }, schedule_display: `once at ${runAt}`, schedule_input: runAt, repeat: { times: 1, completed: 0 } }
    renderPage([once])
    expect(await within(screen.getByTestId('main')).findByText(`once at ${runAt}`)).toBeVisible()
    const detail = await selectJob('Once')
    expect(detail.getByText(`once at ${runAt}`, { selector: 'code' })).toBeVisible()
    await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
    const dialog = await screen.findByRole('form', { name: /edit job/i })
    expect(within(dialog).getByLabelText(/schedule/i, { selector: 'input' })).toHaveValue(runAt)
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }))
    await waitFor(() => expect(api.cronAction).toHaveBeenCalledTimes(1))
    expect(api.cronAction).toHaveBeenCalledWith('update', expect.objectContaining({ job_id: '0nce0000once', schedule: runAt }))
  })

  it('sends a script-only save with its cleared name and monitor, and names the server\'s monitor refusal in the user\'s language (TAL-2479)', async () => {
    vi.mocked(api.cronAction).mockRejectedValue(new ApiError({ kind: 'http', status: 400, code: 'cron_monitor_no_agent', path: '/api/crons/update', message: 'server wording' }))
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
    const dialog = await screen.findByRole('form', { name: /edit job/i })
    await userEvent.clear(within(dialog).getByLabelText(/^name$/i))
    // Base UI puts the id on its hidden input, so the switch has no accessible name: it is the first switch in the form.
    await userEvent.click(within(dialog).getAllByRole('switch')[0]!)
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }))
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('A monitor cannot be combined with a script-only job.', 4000, 'error'))
    expect(api.cronAction).toHaveBeenCalledWith('update', expect.objectContaining({ job_id: 'ab12cd34ef56', name: '', no_agent: true, monitor: 'https://example.com/status' }))
    expect(vi.mocked(api.cronAction).mock.calls[0]![1]).not.toHaveProperty('prompt')
  })

  it('refetches the job and its runs once a run leaves the running set', async () => {
    vi.mocked(api.fetchCronBlueprints).mockResolvedValue({ blueprints: [] })
    vi.mocked(api.fetchCronStatus).mockResolvedValue({ running: { ab12cd34ef56: 1 } })
    await openJob('Digest')
    await waitFor(() => expect(api.fetchCronHistory).toHaveBeenCalledTimes(1))
    const listCalls = vi.mocked(api.fetchCrons).mock.calls.length
    // The next status poll (every 10s in the app) reports the run finished.
    vi.mocked(api.fetchCronBlueprints).mockResolvedValue({ blueprints: [] })
    vi.mocked(api.fetchCronStatus).mockResolvedValue({ running: {} })
    await qc.refetchQueries({ queryKey: keys.crons.status })
    await waitFor(() => expect(api.fetchCronHistory).toHaveBeenCalledTimes(2))
    expect(vi.mocked(api.fetchCrons).mock.calls.length).toBeGreaterThan(listCalls)
  })

  it('refetches the runs when a scheduled run bumps last_run_at on the selected job', async () => {
    await openJob('Digest')
    await waitFor(() => expect(api.fetchCronHistory).toHaveBeenCalledTimes(1))
    // The next list poll (every 30s in the app) carries the new last_run_at; the status map never saw this run.
    vi.mocked(api.fetchCrons).mockResolvedValue(cronList([{ ...full, last_run_at: '2026-09-18T09:00:00+02:00' }, feed]))
    await qc.refetchQueries({ queryKey: keys.crons.list(false) })
    await waitFor(() => expect(api.fetchCronHistory).toHaveBeenCalledTimes(2))
  })

  it('lets a job whose skills supply the payload be saved without a prompt', async () => {
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
    const dialog = await screen.findByRole('form', { name: /edit job/i })
    await userEvent.clear(within(dialog).getByLabelText(/^prompt$/i))
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }))
    await waitFor(() => expect(api.cronAction).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.cronAction).mock.calls[0]![1]).toMatchObject({ job_id: 'ab12cd34ef56', prompt: '', script: 'collect.sh' })
  })

  it('duplicates into a new editable copy that never reuses the original id', async () => {
    const detail = await openJob('Digest')
    await userEvent.click(detail.getByRole('button', { name: /duplicate/i }))
    const dialog = await screen.findByRole('form', { name: /duplicate job/i })
    expect(within(dialog).getByLabelText(/^name$/i)).toHaveValue('Digest (copy)')
    expect(within(dialog).getByLabelText(/^prompt$/i)).toHaveValue('Summarise the inbox')
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }))
    await waitFor(() => expect(api.cronAction).toHaveBeenCalledTimes(1))
    const [action, body] = vi.mocked(api.cronAction).mock.calls[0]!
    expect(action).toBe('create')
    expect(body).toMatchObject({ name: 'Digest (copy)', schedule: '0 9 * * *', prompt: 'Summarise the inbox', skills: ['inbox', 'summary'], script: 'collect.sh', monitor: 'https://example.com/status', continuity: true, context_from: ['feed0000feed'], reasoning_effort: 'high', model: 'gpt-5.6-sol', provider: 'openai-codex', deliver: 'telegram', profile: 'work', notify_on_success: false, notify_on_failure: true, toast_notifications: false })
    expect(body).not.toHaveProperty('job_id')
    expect(JSON.stringify(body)).not.toContain('ab12cd34ef56')
  })

  it('toggles notify on success and failure, disabling completion toasts when both are off without losing its value', async () => {
    const enabledJob: CronJob = { ...feed, notify_on_success: true, notify_on_failure: true, toast_notifications: true }
    const detail = await openJob('Feed', [enabledJob])
    await userEvent.click(detail.getByRole('button', { name: /^edit/i }))
    const dialog = await screen.findByRole('form', { name: /edit job/i })
    const onSuccess = within(dialog).getByRole('switch', { name: /^notify on success$/i })
    const onFailure = within(dialog).getByRole('switch', { name: /^notify on failure$/i })
    const toasts = within(dialog).getByRole('switch', { name: /^completion toasts$/i })
    expect(onSuccess).toBeChecked()
    expect(onFailure).toBeChecked()
    expect(toasts).not.toHaveAttribute('aria-disabled', 'true')
    expect(toasts).toBeChecked()

    await userEvent.click(onSuccess)
    expect(onSuccess).not.toBeChecked()
    expect(toasts).not.toHaveAttribute('aria-disabled', 'true')

    await userEvent.click(onFailure)
    expect(onFailure).not.toBeChecked()
    expect(toasts).toHaveAttribute('aria-disabled', 'true')
    await userEvent.click(toasts)
    expect(toasts).toBeChecked()

    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }))
    await waitFor(() => expect(api.cronAction).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.cronAction).mock.calls[0]![1]).toMatchObject({
      job_id: 'feed0000feed', notify_on_success: false, notify_on_failure: false, toast_notifications: true,
    })
  })

  it('lists the newest 50 runs with the latest preloaded into a collapsed right panel', async () => {
    const detail = await openJob('Digest')
    const history = await detail.findByRole('region', { name: /^runs$/i })
    expect(within(history).getAllByRole('row')).toHaveLength(50)
    expect(history).toHaveTextContent('latest 50 of 73')
    expect(api.fetchCronHistory).toHaveBeenCalledWith('ab12cd34ef56')
    // The panel mounts collapsed with the newest run already fetched.
    const panel = await screen.findByRole('complementary', { name: /^runs$/i })
    await waitFor(() => expect(api.fetchCronRun).toHaveBeenCalledTimes(1))
    expect(api.fetchCronRun).toHaveBeenCalledWith('ab12cd34ef56', runs[0]!.filename)
    expect(document.documentElement.dataset.workspacePanel).toBe('closed')
    // Any cell of a row opens it, not only the date.
    await userEvent.click(within(history).getAllByRole('cell')[4]!)
    expect(document.documentElement.dataset.workspacePanel).toBe('open')
    await waitFor(() => expect(api.fetchCronRun).toHaveBeenCalledWith('ab12cd34ef56', runs[1]!.filename))
    // Agent output renders as markdown: the heading becomes an element, not literal text.
    expect(await within(panel).findByRole('heading', { name: 'Not markdown' })).toBeVisible()
    // The panel shows the server-extracted `response`, never the raw `content` front matter (TAL-599).
    expect(panel).not.toHaveTextContent('front-matter-model')
    // Clicking the open row again collapses the panel; the edge tab reopens it.
    await userEvent.click(within(history).getAllByRole('cell')[4]!)
    expect(document.documentElement.dataset.workspacePanel).toBe('closed')
    await userEvent.click(within(panel).getByRole('button', { name: /show workspace panel/i }))
    expect(document.documentElement.dataset.workspacePanel).toBe('open')
  })

  it('shows explicit empty and failed-detail states', async () => {
    vi.mocked(api.fetchCronHistory).mockResolvedValueOnce({ job_id: 'x', runs: [], total: 0, offset: 0 })
    const detail = await openJob('Digest')
    expect(await detail.findByText(/no runs yet/i)).toBeVisible()
    expect(screen.queryByRole('complementary', { name: /^runs$/i })).toBeNull()
    vi.mocked(api.fetchCronRun).mockRejectedValueOnce(new Error('run not found'))
    await selectJob('Feed')
    const panel = await screen.findByRole('complementary', { name: /^runs$/i })
    expect(await within(panel).findByRole('alert')).toHaveTextContent(/could not load this run.*run not found/i)
  })


  // TAL-1762: the Scripts tab renders the server's listing as sent, and Refresh reloads the tab on screen.
  it('switches to the profile\'s scripts and back, and Refresh reloads the tab on screen', async () => {
    const scripts: Awaited<ReturnType<typeof api.fetchCronScripts>> = { directory: '/srv/hermes/scripts', unavailable_reason: null, scripts: [
      { name: 'backup.sh', size: 2048, mtime: 1_789_600_000, description: 'Back up the notes vault' },
      { name: 'feeds/collect.py', size: 512, mtime: 1_789_500_000, description: null },
    ] }
    vi.mocked(api.fetchCronScripts).mockReset().mockResolvedValue(scripts)
    renderPage([full])
    const main = within(screen.getByTestId('main'))
    expect(await main.findByRole('button', { name: /Digest/ })).toBeVisible()
    expect(api.fetchCronScripts).not.toHaveBeenCalled()
    await userEvent.click(main.getByRole('tab', { name: 'Scripts' }))
    const panel = await main.findByRole('tabpanel')
    const backup = await within(panel).findByText('backup.sh')
    expect(backup.closest('li')).toHaveTextContent(/^backup\.sh2\.0 KB · .+Back up the notes vault$/)
    expect(within(panel).getByText('feeds/collect.py').closest('li')).toHaveTextContent(/^feeds\/collect\.py512 B · \S[^·]*$/)
    expect(within(panel).queryByRole('button')).toBeNull()
    expect(main.queryByRole('button', { name: /Digest/ })).toBeNull()
    const jobsRead = vi.mocked(api.fetchCrons).mock.calls.length
    await userEvent.click(main.getByRole('button', { name: /^refresh$/i }))
    await waitFor(() => expect(api.fetchCronScripts).toHaveBeenCalledTimes(2))
    expect(api.fetchCrons).toHaveBeenCalledTimes(jobsRead)
    await userEvent.click(main.getByRole('tab', { name: 'Jobs' }))
    expect(main.getByRole('tab', { name: 'Jobs' })).toHaveAttribute('aria-selected', 'true')
    expect(await main.findByRole('button', { name: /Digest/ })).toBeVisible()
    await userEvent.click(main.getByRole('button', { name: /^refresh$/i }))
    await waitFor(() => expect(api.fetchCrons).toHaveBeenCalledTimes(jobsRead + 1))
    expect(api.fetchCronScripts).toHaveBeenCalledTimes(2)
  })

  it.each([
    { state: 'an empty directory', reason: null, text: 'No scripts in /srv/hermes/scripts' },
    { state: 'a refused directory', reason: 'Permission denied', text: "Can't read scripts: Permission denied" },
  ])('shows the server\'s scripts listing of $state as sent', async ({ reason, text }) => {
    vi.mocked(api.fetchCronScripts).mockReset().mockResolvedValue({ directory: '/srv/hermes/scripts', unavailable_reason: reason, scripts: [] })
    renderPage([full])
    const main = within(screen.getByTestId('main'))
    await userEvent.click(await main.findByRole('tab', { name: 'Scripts' }))
    expect(await within(main.getByRole('tabpanel')).findByText(text)).toBeVisible()
    expect(main.queryByText(reason ? 'No scripts in /srv/hermes/scripts' : /Can't read scripts/)).toBeNull()
  })

  it('explains a needs-attention job and offers resume, run once and diagnostics', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve())
    Object.assign(navigator, { clipboard: { writeText } })
    renderPage([attention, feed])
    const list = within(screen.getByTestId('main'))
    expect(await list.findByRole('button', { name: /Stuck/ })).toHaveTextContent(/needs attention/i)
    expect(list.getByRole('button', { name: /Feed/ })).toHaveTextContent(/active/i)
    const detail = await selectJob('Stuck')
    const banner = detail.getByRole('alert')
    expect(banner).toHaveTextContent(/no next run time/i)
    expect(banner).toHaveTextContent(/may be missing the croniter package/i)
    expect(detail.getByText("No module named 'croniter'")).toBeVisible()
    expect(detail.getByText('telegram: 401')).toBeVisible()
    await userEvent.click(within(banner).getByRole('button', { name: /resume and recalculate/i }))
    expect(api.cronAction).toHaveBeenCalledWith('resume', { job_id: 'a77e0000a77e' })
    await userEvent.click(within(banner).getByRole('button', { name: /run once now/i }))
    expect(api.cronAction).toHaveBeenCalledWith('run', { job_id: 'a77e0000a77e' })
    await userEvent.click(within(banner).getByRole('button', { name: /copy diagnostics/i }))
    expect(writeText).toHaveBeenCalledWith(attention.diagnostics)
  })

  it('offers Run now and Run once now only when the server allows it, with the server\'s refusal reason (TAL-2642)', async () => {
    const held: CronJob = { ...feed, id: 'he1d0000he1d', name: 'Held', derived_state: 'paused', shown_state: 'paused', resumable: true, can_run_now: false, run_now_refusal: 'paused' }
    const finished: CronJob = { ...attention, can_run_now: false, run_now_refusal: 'terminal' }
    renderPage([held, finished, feed])
    let detail = await selectJob('Held')
    expect(detail.getByRole('button', { name: /^run now$/i })).toBeDisabled()
    expect(detail.getByRole('button', { name: /^run now$/i })).toHaveAccessibleDescription('Paused. Resume it to run now.')
    detail = await selectJob('Stuck')
    const banner = detail.getByRole('alert')
    expect(within(banner).getByRole('button', { name: /run once now/i })).toBeDisabled()
    expect(within(banner).getByRole('button', { name: /run once now/i })).toHaveAccessibleDescription('Finished. It has no runs left.')
    expect(within(banner).getByRole('button', { name: /resume and recalculate/i })).toBeEnabled()
    detail = await selectJob('Feed')
    expect(detail.getByRole('button', { name: /^run now$/i })).toBeEnabled()
    expect(detail.getByRole('button', { name: /^run now$/i })).not.toHaveAccessibleDescription()
    expect(api.cronAction).not.toHaveBeenCalled()
  })

  it('shows one banner for an unwritable store and a job\'s last failure after a later success (TAL-810)', async () => {
    const recovered: CronJob = { ...feed, last_status: 'ok', last_failure: { at: 1_789_500_000, detail: 'provider timeout' } }
    const store: CronStoreHealth = { profile: 'work', store: '/srv/hermes/cron', error: 'EROFS: Read-only file system', fix: 'free disk space, remount it read-write, or fix permissions on /srv/hermes/cron', since: 1_789_400_000 }
    renderPage([recovered], [store])
    const banner = await within(screen.getByTestId('main')).findByRole('alert')
    expect(banner).toHaveTextContent(/scheduled tasks can.t run/i)
    expect(banner).toHaveTextContent(store.error)
    expect(banner).toHaveTextContent(store.fix)
    const detail = await selectJob('Feed')
    expect(detail.getAllByRole('alert')).toHaveLength(1)
    expect(detail.getByText('Last failure')).toBeVisible()
    expect(detail.getByText('provider timeout')).toBeVisible()
    cleanup()
    renderPage([feed])
    await within(screen.getByTestId('main')).findByRole('button', { name: /Feed/ })
    expect(within(screen.getByTestId('main')).queryByRole('alert')).toBeNull()
  })

  it('shows the croniter hint only when the server names it (TAL-599)', async () => {
    renderPage([{ ...attention, attention_hint: null }])
    const banner = (await selectJob('Stuck')).getByRole('alert')
    expect(banner).toHaveTextContent("No module named 'croniter'")
    expect(banner).not.toHaveTextContent(/may be missing the croniter package/i)
  })

  it('renders the server state and action: a paused job with a stale error offers Resume', async () => {
    const paused: CronJob = { ...feed, id: 'pa05ed00pa05', name: 'Paused', enabled: false, state: 'paused', next_run_at: null, last_status: 'error', last_error: 'boom', derived_state: 'paused', shown_state: 'paused', needs_attention: false, resumable: true }
    const detail = await openJob('Paused', [paused, feed])
    expect(screen.getByTestId('cron-detail')).toHaveAttribute('data-state', 'paused')
    expect(detail.getByRole('button', { name: /^resume/i })).toBeVisible()
    expect(detail.queryByRole('button', { name: /^pause/i })).toBeNull()
    expect(detail.queryByText(/needs attention/i)).toBeNull()
  })

  it('offers no Pause/Resume when the server omits the derived fields', async () => {
    const bare: CronJob = { ...feed, enabled: false, state: 'paused' }
    delete bare.derived_state; delete bare.needs_attention; delete bare.resumable
    const detail = await openJob('Feed', [bare])
    expect(detail.getByRole('button', { name: /run now/i })).toBeVisible()
    expect(detail.queryByRole('button', { name: /^(pause|resume)/i })).toBeNull()
  })

  it('keeps read-only cross-profile tasks non-mutating and skips their output fetches', async () => {
    const detail = await openJob('Other profile job', [foreign])
    expect(detail.getByRole('note')).toHaveTextContent(/personal/)
    for (const name of [/run/i, /pause|resume/i, /edit/i, /duplicate/i, /delete/i]) expect(detail.queryByRole('button', { name })).toBeNull()
    expect(detail.getByText(/Owner profile: personal/)).toBeVisible()
    expect(api.fetchCronHistory).not.toHaveBeenCalled()
    expect(api.fetchCronRun).not.toHaveBeenCalled()
  })

  it('starts a task from a plugin blueprint and uses the server-filled editor fields', async () => {
    vi.mocked(api.fetchCronBlueprints).mockResolvedValue({ blueprints: [{ key: 'team:brief', title: 'Team brief', description: 'A digest', category: 'daily', source: 'plugin', plugin: 'team', schedule_label: 'Daily', slots: [{ name: 'topic', type: 'text', label: 'Topic', default: null, options: [], optional: false, strict: true, help: '' }] }] })
    vi.mocked(api.fillCronBlueprint).mockResolvedValue({ draft: { name: 'Team brief', prompt: 'Server-filled releases prompt', schedule: '30 8 * * *', deliver: 'local', skills: ['summary'] } })
    renderPage([])
    await userEvent.click(within(screen.getByTestId('main')).getByRole('button', { name: /new job/i }))
    await userEvent.click(await screen.findByRole('button', { name: 'Start from a blueprint' }))
    await userEvent.click(await screen.findByRole('button', { name: /Team brief.*team/ }))
    await userEvent.type(screen.getByLabelText('Topic'), 'releases')
    await userEvent.click(screen.getByRole('button', { name: 'Use blueprint' }))
    expect(await screen.findByDisplayValue('Server-filled releases prompt')).toBeVisible()
    expect(screen.getByDisplayValue('30 8 * * *')).toBeVisible()
    expect(screen.getByDisplayValue('summary')).toBeVisible()
    expect(api.fillCronBlueprint).toHaveBeenCalledWith({ key: 'team:brief', values: { topic: 'releases' } })
    await userEvent.click(screen.getByRole('button', { name: 'Start from a blueprint' }))
    expect(screen.getByRole('button', { name: /Team brief.*team/ })).toBeVisible()
  })

  it('keeps blueprint slot errors editable without creating a task', async () => {
    vi.mocked(api.fetchCronBlueprints).mockResolvedValue({ blueprints: [{ key: 'brief', title: 'Morning brief', description: 'Daily news', category: 'daily', source: 'builtin', plugin: null, schedule_label: 'Daily', slots: [{ name: 'topic', type: 'text', label: 'Topic', default: 'news', options: [], optional: false, strict: true, help: '' }] }] })
    vi.mocked(api.fillCronBlueprint).mockRejectedValue(new Error('Unknown slot value'))
    renderPage([])
    await userEvent.click(within(screen.getByTestId('main')).getByRole('button', { name: /new job/i }))
    await userEvent.click(await screen.findByRole('button', { name: 'Start from a blueprint' }))
    await userEvent.click(screen.getByRole('button', { name: /Morning brief/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Use blueprint' }))
    expect(await screen.findByText('Unknown slot value')).toBeVisible()
    expect(screen.getByLabelText('Topic')).toHaveValue('news')
    expect(api.cronAction).not.toHaveBeenCalled()
  })

  it('can leave the blueprint step when its catalog becomes empty', async () => {
    vi.mocked(api.fetchCronBlueprints).mockResolvedValue({ blueprints: [{ key: 'brief', title: 'Morning brief', description: 'Daily news', category: 'daily', source: 'builtin', plugin: null, schedule_label: 'Daily', slots: [] }] })
    renderPage([])
    await userEvent.click(within(screen.getByTestId('main')).getByRole('button', { name: /new job/i }))
    await userEvent.click(await screen.findByRole('button', { name: 'Start from a blueprint' }))
    act(() => { qc.setQueryData(keys.crons.blueprints, { blueprints: [] }) })
    const step = screen.getByRole('region', { name: 'Start from a blueprint' })
    await userEvent.click(within(step).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByLabelText('Name')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Start from a blueprint' })).toBeNull()
  })

  it('loads scheduled-task reasoning effort choices from the server field and labels Persistent (TAL-3247)', async () => {
    vi.mocked(api.fetchCrons).mockResolvedValue({ ...cronList([feed]), reasoning_effort_options: ['none', 'low', 'high', 'persistent'] })
    qc = testQueryClient()
    render(<Page />)
    await userEvent.click(await within(screen.getByTestId('main')).findByRole('button', { name: /new job/i }))
    const form = within(await screen.findByRole('form', { name: /new job/i }))
    await userEvent.click(form.getByText(/^advanced$/i))
    await userEvent.click(form.getByRole('combobox', { name: /^reasoning effort$/i }))
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Default (follow config)', 'None', 'Low', 'High', 'Persistent'])
    await userEvent.click(screen.getByRole('option', { name: 'Persistent' }))
    await userEvent.type(form.getByLabelText(/^schedule$/i), '0 9 * * *')
    await userEvent.type(form.getByLabelText(/^prompt$/i), 'Run check')
    await userEvent.click(form.getByRole('button', { name: /^save$/i }))
    await waitFor(() => expect(api.cronAction).toHaveBeenCalledWith('create', expect.objectContaining({ reasoning_effort: 'persistent' })))
  })

})
