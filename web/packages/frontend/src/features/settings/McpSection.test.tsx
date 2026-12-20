import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { McpCostPolicySchema, type McpEventsSchema, type McpParallelCallsSchema, type McpToolFilterSchema } from '@maudecode/talaria-web-contracts'
import type { z } from 'zod'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'

// A stateful stand-in for the server: the PATCH flips config, and the next GET reports the server's new status.
const enabled: Record<string, boolean> = { github: true }
const TOOLS = [{ name: 'create_issue', server: 'github', description: 'Open an issue', status: 'active' as const }, { name: 'list_pulls', server: 'github', description: 'List pull requests', status: 'active' as const }]
vi.mock(import('../../api/endpoints'), async () => {
  const { contractOutput } = await import('../../test/responses')
  return {
  saveMcpCostPolicy: vi.fn(),
  saveMcpEvents: vi.fn(),
  saveMcpToolFilter: vi.fn(),
  saveMcpParallelCalls: vi.fn(),
  fetchMcpServers: vi.fn(() => Promise.resolve(contractOutput('mcp.servers', { toggle_supported: true, reload_required: true, servers: Object.entries(enabled).map(([name, on]) => ({ name, transport: 'stdio', enabled: on, status: on ? 'active' : 'disabled', can_toggle: true, health: on ? 'unhealthy' : 'not_checked', tool_count: on ? 2 : null })) }))),
  fetchMcpTools: vi.fn((q: string) => Promise.resolve(contractOutput('mcp.tools', { tools: TOOLS.filter((t) => !q || t.name.includes(q)), total: TOOLS.length }))),
  toggleMcpServer: vi.fn((name: string, on: boolean) => { enabled[name] = on; return Promise.resolve(contractOutput('mcp.toggle', { ok: true, name, enabled: on })) }),
  }
})
vi.mock('../toast/toast', () => ({ showToast: vi.fn() }))
import * as api from '../../api/endpoints'
import { applyLocale } from '../../i18n/runtime'
import { showToast } from '../toast/toast'
import { McpSection } from './McpSection'
import { testQueryClient } from '../../test/fixtures'

function renderMcp() {
  const qc = testQueryClient()
  render(<QueryClientProvider client={qc}><McpSection /></QueryClientProvider>)
}

describe('McpSection', () => {
  afterEach(async () => { await applyLocale('en', { persist: false }) })

  it('renders server status, tool count, tool list and toggle toast in German (TAL-1607)', async () => {
    enabled.github = true
    await applyLocale('de', { persist: false })
    renderMcp()
    const toggle = await screen.findByRole('switch', { name: 'github' })
    const row = toggle.closest('li')!
    expect(within(row).getByText('Aktiv')).toBeInTheDocument()
    expect(within(row).getByText('2 Tools')).toBeInTheDocument()
    expect(await screen.findByRole('list', { name: 'MCP-Tools' })).toBeInTheDocument()
    await userEvent.click(toggle)
    await waitFor(() => expect(within(row).getByText('Deaktiviert')).toBeInTheDocument())
    expect(showToast).toHaveBeenLastCalledWith('MCP-Server «github» deaktiviert.')
    enabled.github = true
  })

  it('shows package provenance and rolls a refused optimistic policy edit back', async () => {
    const policy = McpCostPolicySchema.parse(JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/mcp-cost-policy.json'), 'utf8')))
    const original = vi.mocked(api.fetchMcpServers).getMockImplementation()!
    vi.mocked(api.fetchMcpServers).mockResolvedValue({ servers: [{ name: 'paid', cost_policy: policy }] })
    let reject: (error: Error) => void = () => undefined
    vi.mocked(api.saveMcpCostPolicy).mockImplementation(() => new Promise((_resolve, fail) => { reject = fail }))
    try {
      renderMcp()
      await userEvent.click(await screen.findByText('Cost policy'))
      expect(screen.getByText('Native override')).toBeInTheDocument()
      expect(screen.getByText('Portable package')).toBeInTheDocument()
      expect(screen.getByText('credits · Portable package')).toBeInTheDocument()
      const input = screen.getByRole('textbox', { name: 'Per-chat limit' })
      await userEvent.clear(input)
      await userEvent.type(input, '7')
      await userEvent.click(screen.getByRole('button', { name: 'Save policy' }))
      expect(input).toHaveValue('7')
      expect(api.saveMcpCostPolicy).toHaveBeenCalledWith('paid', policy.revision, { spend_limit: 7 })
      reject(new Error('refused'))
      await waitFor(() => expect(input).toHaveValue('0'))
    } finally { vi.mocked(api.fetchMcpServers).mockImplementation(original) }
  })

  it('shows native event states and rolls a refused optimistic opt-in back (TAL-1510)', async () => {
    const cases = Object.fromEntries((JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/mcp-events.json'), 'utf8')) as { cases: { name: string; expected: z.infer<typeof McpEventsSchema> }[] }).cases.map((c) => [c.name, c.expected]))
    const original = vi.mocked(api.fetchMcpServers).getMockImplementation()!
    let pushEvents = cases.opt_out!
    vi.mocked(api.fetchMcpServers).mockImplementation(() => Promise.resolve({ servers: [
      { name: 'pending', events: cases.opt_in_without_public_url },
      { name: 'hooks', events: pushEvents },
      { name: 'unread', events: cases.native_error_opted_out },
    ] }))
    let settle: { resolve: () => void; reject: (error: Error) => void } = { resolve: () => undefined, reject: () => undefined }
    vi.mocked(api.saveMcpEvents).mockImplementation(() => new Promise((done, fail) => { settle = { resolve: () => done({ ok: true, server: { name: 'hooks' } }), reject: fail } }))
    try {
      renderMcp()
      const pendingRow = (await screen.findByText('pending')).closest('li')!
      expect(within(pendingRow).getByText('Needs HTTPS public URL')).toBeInTheDocument()
      const unreadRow = screen.getByText('unread').closest('li')!
      expect(within(unreadRow).queryByText('Events')).not.toBeInTheDocument()
      const hooksRow = screen.getByText('hooks').closest('li')!
      expect(within(hooksRow).queryByText('Off')).not.toBeInTheDocument()
      await userEvent.click(within(hooksRow).getByText('Events'))
      const toggle = within(hooksRow).getByRole('switch', { name: 'Experimental events for hooks' })
      expect(toggle).not.toBeChecked()
      await userEvent.click(toggle)
      expect(toggle).toBeChecked()
      expect(api.saveMcpEvents).toHaveBeenLastCalledWith('hooks', true)
      settle.reject(new Error('refused'))
      await waitFor(() => expect(toggle).not.toBeChecked())
      expect(showToast).toHaveBeenLastCalledWith("Couldn't change MCP events.", 5000, 'error')

      await userEvent.click(toggle)
      expect(toggle).toBeChecked()
      pushEvents = cases.connected_subscription!
      settle.resolve()
      await waitFor(() => expect(within(hooksRow).getByText('Subscribed')).toBeInTheDocument())
      expect(within(hooksRow).getByText('1 active · 1 paused')).toBeInTheDocument()
      expect(toggle).toBeChecked()
    } finally { vi.mocked(api.fetchMcpServers).mockImplementation(original) }
  })

  it('saves a plugin server\'s tool filter optimistically, rolls a refusal back and settles on the server filter (TAL-2932)', async () => {
    const original = vi.mocked(api.fetchMcpServers).getMockImplementation()!
    let filter: z.infer<typeof McpToolFilterSchema> = { mode: 'exclude', tools: ['beta'], can_edit: true }
    vi.mocked(api.fetchMcpServers).mockImplementation(() => Promise.resolve({ toggle_supported: true, servers: [{ name: 'pkg', transport: 'stdio', enabled: true, status: 'active', can_toggle: true, tool_filter: filter }] }))
    let settle: { resolve: () => void; reject: (error: Error) => void } = { resolve: () => undefined, reject: () => undefined }
    vi.mocked(api.saveMcpToolFilter).mockImplementation(() => new Promise((done, fail) => { settle = { resolve: () => done({ ok: true, server: { name: 'pkg' } }), reject: fail } }))
    try {
      renderMcp()
      expect(await screen.findByRole('switch', { name: 'pkg' })).toBeChecked()
      await userEvent.click(screen.getByText('Tool filter'))
      const mode = screen.getByRole('combobox', { name: 'Tools' })
      const save = async () => {
        await userEvent.click(mode)
        await userEvent.click(await screen.findByRole('option', { name: 'Only these' }))
        const names = screen.getByRole('textbox', { name: 'Tool names' })
        await userEvent.clear(names)
        await userEvent.type(names, 'alpha, gamma')
        await userEvent.click(screen.getByRole('button', { name: 'Save tool filter for pkg' }))
        expect(mode).toHaveTextContent('Only these')
        expect(api.saveMcpToolFilter).toHaveBeenLastCalledWith('pkg', { include: ['alpha', 'gamma'] })
      }
      expect(mode).toHaveTextContent('All but these')
      expect(screen.getByRole('textbox', { name: 'Tool names' })).toHaveValue('beta')
      await save()
      settle.reject(new Error('refused'))
      await waitFor(() => expect(mode).toHaveTextContent('All but these'))
      expect(screen.getByRole('textbox', { name: 'Tool names' })).toHaveValue('beta')
      expect(showToast).toHaveBeenLastCalledWith("Couldn't change the tool filter.", 5000, 'error')

      await save()
      filter = { mode: 'include', tools: ['alpha'], can_edit: true }
      settle.resolve()
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Tool names' })).toHaveValue('alpha'))
      expect(mode).toHaveTextContent('Only these')
    } finally { vi.mocked(api.fetchMcpServers).mockImplementation(original) }
  })

  it('offers a plugin server\'s switch from its row menu, through the same write (TAL-2932)', async () => {
    const original = vi.mocked(api.fetchMcpServers).getMockImplementation()!
    vi.mocked(api.fetchMcpServers).mockImplementation(() => Promise.resolve({ toggle_supported: true, servers: [{ name: 'pkg', transport: 'stdio', enabled: true, status: 'active', can_toggle: true }] }))
    let finish: () => void = () => undefined
    vi.mocked(api.toggleMcpServer).mockImplementationOnce((name, on) => new Promise((done) => { finish = () => done({ ok: true, name, enabled: on }) }))
    try {
      renderMcp()
      const pkg = await screen.findByRole('switch', { name: 'pkg' })
      fireEvent.contextMenu(pkg.closest('li')!)
      await userEvent.click(within(await screen.findByRole('menu', { name: 'Actions for pkg' })).getByRole('menuitem', { name: 'Disable this MCP server' }))
      expect(pkg).not.toBeChecked()
      expect(api.toggleMcpServer).toHaveBeenLastCalledWith('pkg', false)
    } finally { finish(); vi.mocked(api.fetchMcpServers).mockImplementation(original) }
  })

  it('shows the server-derived parallel-calls state and rolls a refused optimistic opt-in back (TAL-2731)', async () => {
    const cases = Object.fromEntries((JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/mcp-parallel-calls.json'), 'utf8')) as { cases: { name: string; expected: z.infer<typeof McpParallelCallsSchema> }[] }).cases.map((c) => [c.name, c.expected]))
    const original = vi.mocked(api.fetchMcpServers).getMockImplementation()!
    let remote = cases.http_opt_out!
    vi.mocked(api.fetchMcpServers).mockImplementation(() => Promise.resolve({ servers: [
      { name: 'remote', parallel_calls: remote },
      { name: 'held', parallel_calls: cases.http_native_callbacks_on },
      { name: 'local', parallel_calls: cases.stdio_opt_out },
    ] }))
    let settle: { resolve: () => void; reject: (error: Error) => void } = { resolve: () => undefined, reject: () => undefined }
    vi.mocked(api.saveMcpParallelCalls).mockImplementation(() => new Promise((done, fail) => { settle = { resolve: () => done({ ok: true, server: { name: 'remote' } }), reject: fail } }))
    try {
      renderMcp()
      const heldRow = (await screen.findByText('held')).closest('li')!
      expect(within(heldRow).getByText('Serial calls')).toBeInTheDocument()
      expect(within(heldRow).getByText('One call at a time: sampling is on · elicitation is on')).toBeInTheDocument()
      expect(within(screen.getByText('local').closest('li')!).queryByText('Parallel calls')).not.toBeInTheDocument()
      const remoteRow = screen.getByText('remote').closest('li')!
      await userEvent.click(within(remoteRow).getByText('Tool calls'))
      const toggle = within(remoteRow).getByRole('switch', { name: 'Parallel tool calls for remote' })
      expect(toggle).not.toBeChecked()
      await userEvent.click(toggle)
      expect(toggle).toBeChecked()
      expect(api.saveMcpParallelCalls).toHaveBeenLastCalledWith('remote', true, remote.endpoint_revision)
      settle.reject(new Error('refused'))
      await waitFor(() => expect(toggle).not.toBeChecked())
      expect(showToast).toHaveBeenLastCalledWith("Couldn't change parallel tool calls.", 5000, 'error')

      await userEvent.click(toggle)
      remote = cases.http_parallel!
      settle.resolve()
      await waitFor(() => expect(within(remoteRow).getByText('Parallel calls')).toBeInTheDocument())
      expect(toggle).toBeChecked()
    } finally { vi.mocked(api.fetchMcpServers).mockImplementation(original) }
  })
})
