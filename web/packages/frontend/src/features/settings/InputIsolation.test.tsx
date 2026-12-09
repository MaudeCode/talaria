import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { BootstrapContext, loadBootstrap } from '../../app/bootstrap'
import { DEFAULT_BOOTSTRAP } from '../../schemas/adapters/memory'

const renders = vi.hoisted(() => ({ workspace: vi.fn(), provider: vi.fn(), passkey: vi.fn(), skill: vi.fn(), server: vi.fn(), tool: vi.fn(), privacy: vi.fn(), plugin: vi.fn() }))
// Count one existing piece of output per real row, without replacing the rows or their controls.
vi.mock('../../paraglide/messages.js', async (original) => {
  const actual = await original<typeof import('../../paraglide/messages.js')>()
  return { ...actual, m: { ...actual.m,
    workspace_move_up: (...args: Parameters<typeof actual.m.workspace_move_up>) => { renders.workspace(); return actual.m.workspace_move_up(...args) },
    delete: (...args: Parameters<typeof actual.m.delete>) => { renders.passkey(); return actual.m.delete(...args) },
    skill_uses: (...args: Parameters<typeof actual.m.skill_uses>) => { renders.skill(args[0].n); return actual.m.skill_uses(...args) },
    mcp_tool_count: (...args: Parameters<typeof actual.m.mcp_tool_count>) => { renders.server(); return actual.m.mcp_tool_count(...args) },
    plugins_row_menu: (...args: Parameters<typeof actual.m.plugins_row_menu>) => { renders.plugin(); return actual.m.plugins_row_menu(...args) },
  } }
})
// The compiler caches a row's output per field it reads, so these rows are counted where memo lets a render through.
vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>()
  const counted: Record<string, () => void> = { McpToolRow: () => renders.tool(), ProviderRow: () => renders.provider() }
  return { ...actual, memo: (...args: Parameters<typeof actual.memo>) => {
    const [Component, compare] = args
    const count = typeof Component === 'function' ? counted[Component.name] : undefined
    if (!count) return actual.memo(...args)
    function CountedRow(props: Record<string, unknown>) {
      count!()
      return actual.createElement(Component, props)
    }
    return actual.memo(CountedRow, compare)
  } }
})
vi.mock('../../api/client', async (original) => ({ ...await original<typeof import('../../api/client')>(), post: vi.fn() }))
// PrivacySettings reads the bootstrap once per page render; its rows do not.
vi.mock('../../app/bootstrap', async (original) => {
  const actual = await original<typeof import('../../app/bootstrap')>()
  return { ...actual, loadBootstrap: vi.fn(), useBootstrap: () => { renders.privacy(); return actual.useBootstrap() } }
})
const skills = ['abcdefghij one', 'abcdefghij two', 'zebra'].map((name) => ({ name, description: name, category: 'test' }))
const tools = skills.map((s) => ({ name: s.name, server: 'test', status: 'active' }))
vi.mock(import('../../api/endpoints'), async (original) => {
  const { agentHealth, contractOutput, passkeysList, pendingWritesList } = await import('../../test/responses')
  return {
  ...await original(),
  fetchWorkspaces: vi.fn(() => Promise.resolve(contractOutput('workspaces.list', { workspaces: [{ path: '/test/one', name: 'One' }, { path: '/test/two', name: 'Two' }], last: null }))),
  // The server's filter answer: each call returns new row objects, as a real response does.
  fetchProviders: vi.fn((q = '') => {
    const providers = [{ id: 'one', has_key: true, setup: 'key' as const }, { id: 'two', has_key: true, setup: 'key' as const }, { id: 'local', has_key: true, is_self_hosted: true, base_url: '', setup: 'self_hosted' as const }].filter((p) => p.id.includes(q))
    return Promise.resolve(contractOutput('providers.list', { providers, groups: providers.length ? [{ id: 'available', provider_ids: providers.map((p) => p.id) }] : [] }))
  }),
  fetchProviderQuotas: vi.fn(() => Promise.resolve(contractOutput('providers.quotas', { version: 1, computed_at: '2030-01-01T00:00:00Z', scope_id: 's', profile_id: 'default', active_provider: null, requested_source_id: null, missing_source: false, sources: [] }))),
  fetchModels: vi.fn(() => Promise.resolve(contractOutput('models.list', { groups: [] }))),

  saveSettings: vi.fn(),
  fetchSkillContent: vi.fn(() => Promise.resolve(contractOutput('skills.content', { content: 'Skill content', editable: false }))),
  fetchSettings: vi.fn(() => Promise.resolve(contractOutput('settings.get', { password_auth_enabled: true, password_state: 'ok' as const, default_model: '' }))),
  fetchSystemHealth: vi.fn(() => Promise.resolve(contractOutput('ops.system', { status: 'ok', display_state: 'ok' }))),
  fetchAgentHealth: vi.fn(() => Promise.resolve(agentHealth())),
  fetchUpdatesCheck: vi.fn(() => Promise.resolve(contractOutput('updates.check', {}))),
  fetchWhatsNew: vi.fn(() => Promise.resolve(contractOutput('whatsNew', { announcement: null, presentation: null, eligible: false, observation: null, acknowledgement: null }))),
  passkeysList: vi.fn(() => Promise.resolve(passkeysList(['one', 'Laptop'], ['two', 'Phone']))),
  // The server's filter answer, as for providers and plugins.
  fetchSkills: vi.fn(({ q = '' } = {}) => Promise.resolve(contractOutput('skills.list', { skills: skills.filter((s) => s.name.includes(q)).map((s) => ({ ...s })), total: 3, categories: ['test'], profile: 'default' }))),
  fetchSkillsUsage: vi.fn(() => Promise.resolve(contractOutput('skills.usage', { usage: Object.fromEntries(skills.map((s, i) => [s.name, { use_count: i + 1 }])) }))),
  fetchPendingWrites: vi.fn(() => Promise.resolve(pendingWritesList('skills'))),
  fetchMcpServers: vi.fn(() => Promise.resolve(contractOutput('mcp.servers', { toggle_supported: true, servers: [{ name: 'test', status: 'configured', enabled: true, can_toggle: true, tool_count: 3 }] }))),
  // The server's filter answer: each call returns new row objects, as a real response does.
  fetchPlugins: vi.fn((q = '') => Promise.resolve(contractOutput('plugins', { read_only: false, total: 2, plugins: [{ key: 'one', name: 'One', enabled: true, update: { available: true } }, { key: 'two', name: 'Two', enabled: true, settings: [] }].filter((p) => p.key.includes(q)) }))),
  fetchMcpTools: vi.fn((q: string) => Promise.resolve(contractOutput('mcp.tools', { tools: tools.filter((t) => t.name.includes(q)).map((t) => ({ ...t })), total: 3 }))),
  }
})
import * as api from '../../api/endpoints'
import { configureClient, post, resetClientForTests, type Transport } from '../../api/client'
import { ApiError } from '../../schemas/common'
import { WorkspacesPage } from '../workspaces/WorkspacesPage'
import { ProvidersSection } from './ProvidersSection'
import { AccessSection } from './AccessSection'
import { SkillsPage } from '../skills/SkillsPage'
import { McpSection } from './McpSection'
import { PluginsSection } from './PluginsSection'
import { PrivacySettings } from './PrivacySettings'
import { testQueryClient } from '../../test/fixtures'

const clients: QueryClient[] = []
const unexpectedRequest = vi.fn<Transport>(() => Promise.reject(new Error('Unexpected HTTP request in input isolation test')))
function mount(children: ReactNode) {
  const qc = testQueryClient()
  clients.push(qc)
  const bootstrap = { ...DEFAULT_BOOTSTRAP, auth: { ...DEFAULT_BOOTSTRAP.auth, can_manage_server: true, passkey_feature_flag: true } }
  const ui = <QueryClientProvider client={qc}><BootstrapContext.Provider value={bootstrap}>{children}</BootstrapContext.Provider></QueryClientProvider>
  // Providers navigates after a key save (TAL-2136); the router renders the page synchronously from its one root route.
  const router = createRouter({ routeTree: createRootRoute({ component: () => ui }), history: createMemoryHistory({ initialEntries: ['/'] }) })
  return render(<RouterProvider router={router} />)
}
beforeEach(() => { vi.clearAllMocks(); configureClient({ transport: unexpectedRequest }) })
afterEach(() => {
  for (const qc of clients.splice(0)) qc.clear()
  vi.useRealTimers()
  resetClientForTests()
  expect(unexpectedRequest).not.toHaveBeenCalled()
})
const reset = (counter: typeof renders.workspace) => { expect(counter).toHaveBeenCalled(); counter.mockClear() }

describe('input render isolation (TAL-1405)', () => {
  it('typing ten rename characters renders no workspace rows', async () => {
    mount(<WorkspacesPage />)
    const row = (await screen.findByText('One')).closest('li')!
    await userEvent.click(within(row).getByRole('button', { name: 'Workspace actions' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByRole('textbox')
    reset(renders.workspace)
    await userEvent.type(input, 'abcdefghij')
    expect(input).toHaveValue('Oneabcdefghij')
    expect(renders.workspace).not.toHaveBeenCalled()
  })

  it.each(['key', 'self-hosted'] as const)('typing ten %s characters renders no provider rows', async (kind) => {
    mount(<ProvidersSection />)
    await screen.findByText('one')
    const row = document.querySelector(`[data-provider="${kind === 'key' ? 'one' : 'local'}"]`)!
    await userEvent.click(within(row as HTMLElement).getByRole('button', { name: kind === 'key' ? 'Set key' : 'Set up' }))
    const input = kind === 'key' ? screen.getByLabelText('one API key') : screen.getByLabelText('Base URL')
    reset(renders.provider)
    await userEvent.type(input, 'abcdefghij')
    expect(input).toHaveValue('abcdefghij')
    expect(renders.provider).not.toHaveBeenCalled()
  })

  it('provider filtering renders only rows entering the visible list (TAL-2077)', async () => {
    mount(<ProvidersSection />)
    await screen.findByText('one')
    const input = screen.getByRole('searchbox', { name: 'Filter providers' })
    reset(renders.provider)
    await userEvent.type(input, 'one')
    await waitFor(() => expect(document.querySelector('[data-provider="two"]')).toBeNull())
    expect(document.querySelector('[data-provider="one"]')).not.toBeNull()
    expect(renders.provider).not.toHaveBeenCalled()
    await userEvent.clear(input)
    await waitFor(() => expect(document.querySelector('[data-provider="two"]')).not.toBeNull())
    expect(renders.provider).toHaveBeenCalledTimes(2)
  })

  it('plugin filtering renders only rows entering the visible list (TAL-2082)', async () => {
    mount(<PluginsSection />)
    await screen.findByText('One')
    const input = screen.getByRole('searchbox', { name: 'Filter plugins' })
    reset(renders.plugin)
    await userEvent.type(input, 'one')
    await waitFor(() => expect(document.querySelector('[data-plugin="two"]')).toBeNull())
    expect(document.querySelector('[data-plugin="one"]')).not.toBeNull()
    expect(renders.plugin).not.toHaveBeenCalled()
    await userEvent.clear(input)
    await waitFor(() => expect(document.querySelector('[data-plugin="two"]')).not.toBeNull())
    expect(renders.plugin).toHaveBeenCalledTimes(1)
  })

  it('typing ten characters in each password renders no passkey rows', async () => {
    mount(<AccessSection />)
    await screen.findByText('Laptop')
    await userEvent.click(screen.getByRole('button', { name: 'Change' }))
    reset(renders.passkey)
    for (const label of ['Enter current password…', 'Enter new password…']) {
      const input = screen.getByLabelText(label)
      await userEvent.type(input, 'abcdefghij')
      expect(input).toHaveValue('abcdefghij')
    }
    expect(renders.passkey).not.toHaveBeenCalled()
  })

  it.each(['Trusted link hosts'])('typing ten characters in %s does not re-render the Privacy page (TAL-2102)', async (label) => {
    mount(<PrivacySettings />)
    await userEvent.click(await screen.findByRole('button', { name: label }))
    const input = screen.getByRole('textbox', { name: label })
    reset(renders.privacy)
    await userEvent.type(input, 'abcdefghij')
    expect((input as HTMLInputElement).value).toMatch(/abcdefghij$/)
    expect(renders.privacy).not.toHaveBeenCalled()
  })

  it('submits the isolated key draft and discards it when the form is reopened', async () => {
    vi.mocked(post).mockResolvedValue({ ok: true })
    mount(<ProvidersSection />)
    await screen.findByText('one')
    const row = document.querySelector<HTMLElement>('[data-provider="one"]')!
    await userEvent.click(within(row).getByRole('button', { name: 'Set key' }))
    await userEvent.type(screen.getByLabelText('one API key'), ' synthetic-key ')
    await userEvent.click(within(document.querySelector<HTMLElement>('[data-provider-setup="one"]')!).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(post).toHaveBeenCalledWith('api/providers', { provider: 'one', api_key: 'synthetic-key' }, expect.anything(), { retries: 0 }))
    await waitFor(() => expect(screen.queryByLabelText('one API key')).toBeNull())
    await userEvent.click(within(row).getByRole('button', { name: 'Set key' }))
    expect(screen.getByLabelText('one API key')).toHaveValue('')
  })

  it('keeps both password drafts on refusal and submits them on retry', async () => {
    vi.mocked(api.saveSettings).mockRejectedValueOnce(new ApiError({ kind: 'http', status: 403, path: '/api/settings', message: 'Wrong current password' })).mockResolvedValue({ ok: true })
    mount(<AccessSection />)
    // TAL-2143: the row says a password is set, and its field shows only once Change is pressed.
    expect(within(await screen.findByRole('region', { name: 'Sign-in' })).getByText('Set')).toBeVisible()
    expect(screen.queryByLabelText('Enter new password…')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Change' }))
    const current = screen.getByLabelText('Enter current password…')
    const next = screen.getByLabelText('Enter new password…')
    await userEvent.type(current, ' current-password ')
    await userEvent.type(next, ' next-password ')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    expect(current).toHaveValue(' current-password ')
    expect(next).toHaveValue(' next-password ')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.saveSettings).toHaveBeenLastCalledWith({ _set_password: 'next-password', _current_password: ' current-password ' }))
    // A saved password closes the form, and its drafts with it.
    await waitFor(() => expect(screen.queryByLabelText('Enter new password…')).toBeNull())
    await userEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(screen.getByLabelText('Enter new password…')).toHaveValue('')
    expect(screen.getByLabelText('Enter current password…')).toHaveValue('')
    // TAL-2158: the saved password rereads bootstrap, so the sidebar's no-password warning goes without a reload.
    expect(loadBootstrap).toHaveBeenCalledTimes(1)
  })

  it('TAL-2158: the Quieter no-password warning switch rereads bootstrap once its save lands, so the sidebar converges on the server level', async () => {
    vi.mocked(api.saveSettings).mockResolvedValue({ ok: true })
    mount(<AccessSection />)
    await userEvent.click(await screen.findByRole('switch', { name: /Quieter no-password warning/ }))
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({ auth_disabled_acknowledged: true }))
    await waitFor(() => expect(loadBootstrap).toHaveBeenCalledTimes(1))
  })

  it('preserves the skill search when returning from a detail', async () => {
    mount(<SkillsPage />)
    await screen.findByText('3 uses')
    await userEvent.type(screen.getByRole('searchbox'), 'abcdefghij')
    await userEvent.click(screen.getByRole('button', { name: /abcdefghij one/ }))
    await screen.findByDisplayValue('Skill content')
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('searchbox')).toHaveValue('abcdefghij')
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'zebra' })).toBeNull())
  })

  it('skill filtering renders only rows entering the visible list', async () => {
    mount(<SkillsPage />)
    await screen.findByText('3 uses')
    const input = screen.getByRole('searchbox')
    reset(renders.skill)
    await userEvent.type(input, 'abcdefghij')
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'zebra' })).toBeNull())
    expect(screen.getByRole('switch', { name: 'abcdefghij one' })).toBeInTheDocument()
    expect(renders.skill).not.toHaveBeenCalled()
    await userEvent.clear(input)
    await waitFor(() => expect(screen.getByRole('switch', { name: 'zebra' })).toBeInTheDocument())
    expect(renders.skill.mock.calls.map(([count]) => count)).toEqual([3])
  })

  it('debounced tool filtering renders no retained tool or server rows', async () => {
    mount(<McpSection />)
    await screen.findByText('zebra')
    reset(renders.server)
    reset(renders.tool)
    vi.mocked(api.fetchMcpTools).mockClear()
    vi.useFakeTimers()
    const input = screen.getByRole('searchbox')
    for (let i = 1; i <= 10; i++) fireEvent.change(input, { target: { value: 'abcdefghij'.slice(0, i) } })
    expect(api.fetchMcpTools).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(api.fetchMcpTools).toHaveBeenCalledExactlyOnceWith('abcdefghij')
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(screen.queryByText('zebra')).toBeNull()
    expect(screen.getByText('abcdefghij one')).toBeInTheDocument()
    expect(renders.server).not.toHaveBeenCalled()
    expect(renders.tool).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(251) })
    expect(screen.getByText('zebra')).toBeInTheDocument()
    expect(renders.server).not.toHaveBeenCalled()
    expect(renders.tool).toHaveBeenCalledTimes(1)
    renders.tool.mockClear()
    vi.mocked(api.fetchMcpTools).mockResolvedValueOnce({ tools: [{ ...tools[0]!, description: 'Updated description' }, { ...tools[1]! }], total: 3 })
    fireEvent.change(input, { target: { value: 'abcdefghi' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(251) })
    expect(api.fetchMcpTools).toHaveBeenLastCalledWith('abcdefghi')
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(screen.getByText('Updated description')).toBeInTheDocument()
    expect(renders.tool).toHaveBeenCalledTimes(1)
    expect(renders.server).not.toHaveBeenCalled()
  })
})
