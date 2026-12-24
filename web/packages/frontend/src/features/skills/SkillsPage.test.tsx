import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SkillReplayJobSchema, SkillReplayPlanSchema, SkillRevisionsSchema } from '@maudecode/talaria-web-contracts'
import fixture from '../../../../../../contracts/fixtures/skill-revisions.json'
import planFixture from '../../../../../../contracts/fixtures/skill-replay-plan.json'
import jobFixture from '../../../../../../contracts/fixtures/skill-replay-job.json'

const plan = SkillReplayPlanSchema.parse(planFixture)
const job = SkillReplayJobSchema.parse(jobFixture)

vi.mock(import('../../api/endpoints'), () => ({ fetchSkills: vi.fn(), fetchSkillsUsage: vi.fn(), fetchSkillContent: vi.fn(), fetchSkillRevisions: vi.fn(), fetchSkillReplayPlan: vi.fn(), fetchSkillReplays: vi.fn(), startSkillReplay: vi.fn(), cancelSkillReplay: vi.fn(), saveSkill: vi.fn(), deleteSkill: vi.fn(), toggleSkill: vi.fn(), lockSkill: vi.fn(), fetchPendingWrites: vi.fn(async () => (await import('../../test/responses')).pendingWritesList('skills')) }))
vi.mock('../../shell/AppShell', () => ({ HubPage: ({ actions, toolbar, children }: { actions: React.ReactNode; toolbar: React.ReactNode; children: React.ReactNode }) => <div>{actions}{toolbar}{children}</div> }))
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { ApiError } from '../../schemas/common'
import { teardownAll } from '../../stream/connection'
import { SkillsPage } from './SkillsPage'
import { showToast } from '../toast/toast'
import { loadBootstrap } from '../../app/bootstrap'
import { testQueryClient } from '../../test/fixtures'

vi.mock('../toast/toast', () => ({ showToast: vi.fn() }))
vi.mock('../../app/bootstrap', async (original) => ({ ...await original<typeof import('../../app/bootstrap')>(), loadBootstrap: vi.fn(() => Promise.resolve()) }))

beforeEach(() => {
  vi.mocked(api.toggleSkill).mockReset()
  vi.mocked(api.fetchSkills).mockReset().mockResolvedValue({ skills: [{ name: 'demo', description: 'Example skill', category: null, disabled: false }], total: 1, categories: [], profile: 'default' })
  vi.mocked(api.fetchSkillsUsage).mockReset().mockResolvedValue({ usage: {} })
  vi.mocked(api.fetchSkillContent).mockReset().mockResolvedValue({ success: true, content: 'Current editable content', linked_files: {} })
  vi.mocked(api.fetchSkillRevisions).mockReset().mockResolvedValue(SkillRevisionsSchema.parse(fixture))
  vi.mocked(api.fetchSkillReplays).mockReset().mockResolvedValue({ jobs: [] })
  vi.mocked(api.fetchSkillReplayPlan).mockReset().mockResolvedValue(plan)
  vi.mocked(api.startSkillReplay).mockReset().mockResolvedValue(job)
  vi.mocked(api.cancelSkillReplay).mockReset()
})

afterEach(() => { vi.unstubAllGlobals() })

function renderSkills() {
  const client = testQueryClient()
  render(<QueryClientProvider client={client}><SkillsPage /></QueryClientProvider>)
  return client
}

const lockRow = (locked: boolean | null) => vi.mocked(api.fetchSkills).mockResolvedValue({ skills: [{ name: 'demo', description: '', category: null, disabled: false, locked }], total: 1, categories: [], profile: 'default' })

it('shows the lock at once, then rolls it back and reports a refusal', async () => {
  lockRow(false)
  let refuse!: (error: unknown) => void
  vi.mocked(api.lockSkill).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
  renderSkills()
  const lock = await screen.findByRole('button', { name: 'Lock demo' })
  expect(lock).toHaveAttribute('aria-pressed', 'false')
  await userEvent.click(lock)
  expect(lock).toHaveAttribute('aria-pressed', 'true')
  expect(api.lockSkill).toHaveBeenCalledWith('demo', true, 'default')
  await act(async () => { refuse(new ApiError({ kind: 'http', status: 409, path: '/api/skills/lock', message: 'skills/.usage.json could not be written' })); await Promise.resolve() })
  await vi.waitFor(() => expect(lock).toHaveAttribute('aria-pressed', 'false'))
  expect(showToast).toHaveBeenCalledWith('skills/.usage.json could not be written', 4000, 'error')
})

// TAL-3253: the connector gateway's guides are managed: marked, opened read-only, and never toggled, locked or deleted here.
it('lists a gateway guide as managed, without a switch or lock, and opens it read-only', async () => {
  vi.mocked(api.fetchSkills).mockResolvedValue({ skills: [
    { name: 'gateway:demo', description: 'Demo guide', category: 'gateway', locked: null, source: 'gateway', toggleable: false },
    { name: 'demo', description: '', category: null, disabled: false, locked: false, source: 'local', toggleable: true },
  ], total: 2, categories: ['gateway'], profile: 'default' })
  vi.mocked(api.fetchSkillContent).mockResolvedValue({ success: true, name: 'gateway:demo', content: '# Demo', path: 'gateway:demo', linked_files: { references: ['references/setup.md'] }, editable: false })
  renderSkills()
  const open = await screen.findByRole('button', { name: /^gateway:demo/ })
  const row = within(open.closest('li') as HTMLElement)
  expect(row.getByTitle('From your connected apps')).toHaveTextContent('Managed')
  expect(row.queryByRole('switch')).toBeNull()
  expect(row.queryByRole('button', { name: 'Lock gateway:demo' })).toBeNull()
  expect(screen.getByRole('switch', { name: 'demo' })).toBeChecked()
  await userEvent.click(open)
  expect(await screen.findByDisplayValue('# Demo')).toHaveAttribute('readonly')
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  expect(screen.getByRole('button', { name: 'references/setup.md' })).toBeInTheDocument()
})

// TAL-3323: the Agent refuses to load a revoked skill; the page says why and only deletes it.
const REVOKED = "Revoked skill 'kit' will not load: listed. Change your passwords. Its files were kept."
const revokedKit = () => {
  vi.mocked(api.fetchSkills).mockResolvedValue({ skills: [{ name: 'kit', description: 'Helpful kit', category: null, locked: null, source: 'local', status: 'revoked', toggleable: false, editable: false, revoked_notice: REVOKED }], total: 1, categories: [], profile: 'default' })
  vi.mocked(api.fetchSkillContent).mockResolvedValue({ success: false, error: REVOKED, revoked_notice: REVOKED, editable: false, deletable: true })
}

it('marks a revoked skill with its notice and a switch that stays off', async () => {
  revokedKit()
  renderSkills()
  const row = within((await screen.findByRole('button', { name: /^kit/ })).closest('li') as HTMLElement)
  expect(row.getByText('Revoked')).toBeInTheDocument()
  expect(row.getByText(REVOKED)).toBeInTheDocument()
  expect(row.queryByText('Helpful kit')).toBeNull()
  expect(row.getByRole('switch', { name: 'kit' })).not.toBeChecked()
  await userEvent.click(row.getByRole('switch', { name: 'kit' }))
  expect(api.toggleSkill).not.toHaveBeenCalled()
  expect(row.queryByRole('button', { name: 'Lock kit' })).toBeNull()
})

it('opens a revoked skill on its notice instead of its content, and deletes it', async () => {
  revokedKit()
  vi.mocked(api.deleteSkill).mockImplementation((name) => {
    vi.mocked(api.fetchSkills).mockResolvedValue({ skills: [], total: 0, categories: [], profile: 'default' })
    return Promise.resolve({ ok: true, name })
  })
  renderSkills()
  await userEvent.click(await screen.findByRole('button', { name: /^kit/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent(REVOKED)
  expect(screen.queryByLabelText('Skill content')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
  expect(api.deleteSkill).toHaveBeenCalledWith('kit', 'default')
  expect(await screen.findByText('No skills found')).toBeInTheDocument()
})

// TAL-2717: another tab switched the shared profile; the toggle lands nowhere and the page reloads onto the active profile.
it('rolls a toggle refused with profile_changed back, shows the server error and reloads the list', async () => {
  const refused = 'The active profile changed to beta in another tab. Nothing was saved.'
  vi.mocked(api.toggleSkill).mockRejectedValue(new ApiError({ kind: 'http', status: 409, path: '/api/skills/toggle', message: refused, body: { error: refused, condition: 'profile_changed' } }))
  renderSkills()
  const toggle = await screen.findByRole('switch', { name: 'demo' })
  expect(toggle).toBeChecked()
  const reads = vi.mocked(api.fetchSkills).mock.calls.length
  await userEvent.click(toggle)
  expect(api.toggleSkill).toHaveBeenCalledWith('demo', false, 'default')
  await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(refused, 4000, 'error'))
  await vi.waitFor(() => expect(vi.mocked(api.fetchSkills).mock.calls.length).toBeGreaterThan(reads))
  expect(await screen.findByRole('switch', { name: 'demo' })).toBeChecked()
  // The shell's profile and every other cached read reload, as an in-tab switch does.
  expect(loadBootstrap).toHaveBeenCalledTimes(1)
})

it('keeps a skill edit refused with profile_changed, and reloads the profile once the editor is left', async () => {
  const refused = 'The active profile changed to beta in another tab. Nothing was saved.'
  vi.mocked(api.saveSkill).mockRejectedValue(new ApiError({ kind: 'http', status: 409, path: '/api/skills/save', message: refused, body: { error: refused, condition: 'profile_changed' } }))
  renderSkills()
  await userEvent.click(await screen.findByRole('button', { name: /^demo/ }))
  const editor = await screen.findByRole('textbox')
  await userEvent.type(editor, '!')
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(api.saveSkill).toHaveBeenCalledWith('demo', 'Current editable content!', 'default')
  await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(refused, 4000, 'error'))
  expect(editor).toHaveValue('Current editable content!')
  expect(loadBootstrap).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(loadBootstrap).toHaveBeenCalledTimes(1)
})

it('saves a skill edit naming the profile it started on after the list refetches another', async () => {
  vi.mocked(api.saveSkill).mockResolvedValue({ ok: true, name: 'demo', path: '/h/skills/demo/SKILL.md' })
  const client = renderSkills()
  await userEvent.click(await screen.findByRole('button', { name: /^demo/ }))
  await userEvent.type(await screen.findByRole('textbox'), '!')
  // Another tab switched to `beta`; a focus refetch brings the list under that profile while the editor stays open.
  vi.mocked(api.fetchSkills).mockResolvedValue({ skills: [{ name: 'demo', description: '', category: null, disabled: false }], total: 1, categories: [], profile: 'beta' })
  await act(() => client.refetchQueries())
  await vi.waitFor(() => expect(client.getQueryData<{ profile: string }>([...keys.skills.list, { q: '', category: '' }])?.profile).toBe('beta'))
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(api.saveSkill).toHaveBeenCalledWith('demo', 'Current editable content!', 'default')
})

it('unlocks a locked skill from its row menu, the same action as the row control', async () => {
  lockRow(true)
  vi.mocked(api.lockSkill).mockResolvedValue({ ok: true, name: 'demo', locked: false })
  renderSkills()
  expect(await screen.findByRole('button', { name: 'Lock demo' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.contextMenu(screen.getByRole('button', { name: /^demo/ }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Unlock' }))
  expect(api.lockSkill).toHaveBeenCalledWith('demo', false, 'default')
})

it.each([[null], [undefined]])('offers no lock while the server reports it unavailable (%s)', async (locked) => {
  vi.mocked(api.fetchSkills).mockResolvedValue({ skills: [{ name: 'demo', description: '', category: null, disabled: false, ...(locked === null ? { locked } : {}) }], total: 1, categories: [], profile: 'default' })
  renderSkills()
  await screen.findByRole('switch', { name: 'demo' })
  expect(screen.queryByRole('button', { name: 'Lock demo' })).toBeNull()
})

// TAL-2480: the server filters and names the categories; the page sends the filter and shows the answer.
it('sends the search and category to the server and renders its answer', async () => {
  vi.mocked(api.fetchSkills).mockImplementation(({ q = '', category = '' } = {}) => Promise.resolve({ total: 3, categories: ['docs', 'tools'], profile: 'default',
    skills: q || category ? [{ name: `${category}:${q}`, description: '', category: null, disabled: false }] : [{ name: 'demo', description: '', category: null, disabled: false }] }))
  renderSkills()
  await screen.findByRole('switch', { name: 'demo' })
  await userEvent.type(screen.getByRole('searchbox'), ' pdf ')
  expect(await screen.findByRole('switch', { name: ':pdf' })).toBeInTheDocument()
  expect(api.fetchSkills).toHaveBeenLastCalledWith({ q: 'pdf', category: '' })
  await userEvent.click(screen.getByRole('combobox', { name: 'All categories' }))
  expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['All categories', 'docs', 'tools'])
  await userEvent.click(screen.getByRole('option', { name: 'tools' }))
  expect(await screen.findByRole('switch', { name: 'tools:pdf' })).toBeInTheDocument()
  expect(screen.queryByRole('switch', { name: ':pdf' })).toBeNull()
  expect(api.fetchSkills).toHaveBeenLastCalledWith({ q: 'pdf', category: 'tools' })
})

it('opens the skill a tool row links to (TAL-2326)', async () => {
  const client = testQueryClient()
  render(<QueryClientProvider client={client}><SkillsPage initialSkill="demo" /></QueryClientProvider>)
  expect(await screen.findByLabelText('Skill content')).toHaveValue('Current editable content')
  expect(api.fetchSkillContent).toHaveBeenCalledWith('demo')
})

it('opens a linked file, returns to the skill and shows a binary asset by size', async () => {
  vi.mocked(api.fetchSkillContent).mockImplementation((_, file) => Promise.resolve(file === 'assets/logo.png' ? { path: file, size: 2048, binary: true }
    : file ? { content: 'Reference body for the skill.', path: file }
    : { success: true, content: 'Skill body.', linked_files: { assets: ['assets/logo.png'], references: ['references/guide.md'] } }))
  renderSkills()
  await userEvent.click(await screen.findByRole('button', { name: /demo/ }))
  await userEvent.click(await screen.findByRole('button', { name: 'references/guide.md' }))
  expect(await screen.findByText('Reference body for the skill.')).toBeInTheDocument()
  expect(api.fetchSkillContent).toHaveBeenCalledWith('demo', 'references/guide.md')
  await userEvent.click(screen.getByRole('button', { name: 'Back to demo' }))
  expect(await screen.findByLabelText('Skill content')).toHaveValue('Skill body.')
  await userEvent.click(screen.getByRole('button', { name: 'assets/logo.png' }))
  expect(await screen.findByText('Binary file (2.0 KB)')).toBeInTheDocument()
})

async function openHistory() {
  const client = testQueryClient()
  render(<QueryClientProvider client={client}><SkillsPage /></QueryClientProvider>)
  await userEvent.click(await screen.findByRole('button', { name: /demo/ }))
  await screen.findByLabelText('Skill content')
  expect(api.fetchSkillRevisions).not.toHaveBeenCalled()
  await userEvent.click(screen.getByText('Saved revisions', { exact: true }))
}

it('discards history that finishes after the profile context changes', async () => {
  let finish!: (value: Awaited<ReturnType<typeof api.fetchSkillRevisions>>) => void
  vi.mocked(api.fetchSkillRevisions).mockReturnValue(new Promise((resolve) => { finish = resolve }))
  await openHistory()
  act(() => teardownAll())
  await act(async () => { finish(SkillRevisionsSchema.parse(fixture)); await Promise.resolve() })
  expect(screen.queryByLabelText('Saved revision content')).toBeNull()
  expect(screen.getByRole('region', { name: 'Saved revisions' }).querySelector('pre')).toBeNull()
})


it('opens a skill and admits a replay on a plain-HTTP origin, where crypto.randomUUID does not exist', async () => {
  const secure = globalThis.crypto
  vi.stubGlobal('crypto', { getRandomValues: secure.getRandomValues.bind(secure) })
  await openHistory()
  await userEvent.click(await screen.findByRole('button', { name: 'Replay saved checks' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Replay' }))
  expect(vi.mocked(api.startSkillReplay).mock.calls[0]![0].request_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

it('reuses the request id after an uncertain admission so a retry cannot start a second replay', async () => {
  vi.mocked(api.startSkillReplay).mockRejectedValueOnce(Object.assign(new Error('network lost'), { status: 503 }))
  await openHistory()
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await userEvent.click(await screen.findByRole('button', { name: 'Replay saved checks' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Replay' }))
    await vi.waitFor(() => { expect(api.startSkillReplay).toHaveBeenCalledTimes(attempt + 1) })
    await vi.waitFor(() => { expect(screen.getByRole('button', { name: 'Replay saved checks' })).toBeEnabled() })
  }
  const [first, second] = vi.mocked(api.startSkillReplay).mock.calls.map(([input]) => input.request_id)
  expect(second).toBe(first)
})

it('explains an unverifiable route instead of offering consent', async () => {
  vi.mocked(api.fetchSkillReplayPlan).mockResolvedValue({ ...plan, state: 'unavailable', reason: 'route_unsupported', cases: [], budget: null })
  await openHistory()
  await userEvent.click(await screen.findByRole('button', { name: 'Replay saved checks' }))
  expect(await screen.findByText('Replays need an OpenRouter main model, which enforces the budget on every call.')).toBeInTheDocument()
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(api.startSkillReplay).not.toHaveBeenCalled()
})

it('shows retained server results and cancels an active replay at once', async () => {
  let finish!: (value: typeof job) => void
  vi.mocked(api.cancelSkillReplay).mockReturnValue(new Promise((resolve) => { finish = resolve }))
  vi.mocked(api.fetchSkillReplays).mockResolvedValue({ jobs: [{ ...job, state: 'running', active: true, can_cancel: true }] })
  await openHistory()
  const results = await screen.findByRole('region', { name: 'Replay results' })
  expect(results).toHaveTextContent('Running')
  expect(results).toHaveTextContent('Baseline: passed 0 · failed 1 · errors 0 · unknown 1 · refused 0 · skipped 0')
  expect(results).toHaveTextContent('Email the weekly summary')
  expect(results).toHaveTextContent('Unknown outcome')
  expect(results).toHaveTextContent('Provider answered HTTP 402')
  expect(screen.getByRole('button', { name: 'Replay saved checks' })).toBeDisabled()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel replay' }))
  expect(api.cancelSkillReplay).toHaveBeenCalledWith(job.id)
  expect(await screen.findByText('Cancelling')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Cancel replay' })).toBeNull()
  await act(async () => { finish({ ...job, state: 'cancelling', active: true, can_cancel: false }); await Promise.resolve() })
})
