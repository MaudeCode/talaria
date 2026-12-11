import type { AgentBackupStatus, AgentRestoreStatus } from '@maudecode/talaria-web-contracts'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { BootstrapContext } from '../../app/bootstrap'
import { DEFAULT_BOOTSTRAP } from '../../schemas/adapters/memory'
import { ApiError } from '../../schemas/common'
import { keys } from '../../api/queryKeys'

let settingsState: Record<string, unknown> = {}
/** Fields the server derives into every settings response (TAL-1569). */
const SERVER_FIELDS = { update_channels: ['stable', 'nightly', 'experimental'], agent_update_channel: 'stable', agent_update_channels: ['stable', 'canary', 'main'], agent_channel_selectable: true }
vi.mock(import('../../api/endpoints'), async () => {
  const { agentHealth, contractOutput } = await import('../../test/responses')
  return {
  restartAgent: vi.fn(), shutdownServer: vi.fn(), passkeyRegisterOptions: vi.fn(), passkeyRegister: vi.fn(), passkeyDelete: vi.fn(),
  fetchSettings: vi.fn(() => Promise.resolve(settingsState)),
  fetchSystemHealth: vi.fn(() => Promise.resolve(contractOutput('ops.system', { status: 'ok', display_state: 'ok', display_reason: null }))),
  fetchAgentBackup: vi.fn(() => Promise.resolve({
    scope: 'agent_home', available: false, unavailable_reason: 'agent_unavailable',
    server: 'fixture.invalid', profile: 'default', retention_seconds: 3600, job: null,
  } satisfies AgentBackupStatus)),
  uploadAgentRestore: vi.fn(), confirmAgentRestore: vi.fn(),
  fetchAgentRestore: vi.fn(() => Promise.resolve({
    available: false, can_upload: false, server: 'fixture.invalid', profile: 'default', job: null,
  } satisfies AgentRestoreStatus)),
  fetchAgentHealth: vi.fn(() => Promise.resolve(agentHealth({ display_reason: null }))),
  fetchUpdatesCheck: vi.fn(() => Promise.resolve({ cached: true, webui: current, agent: current })),
  checkUpdatesNow: vi.fn(),
  passkeysList: vi.fn(),
  applyUpdates: vi.fn(),
  cancelUpdateNotification: vi.fn((id: string) => Promise.resolve(contractOutput('updateNotifications.cancel', {
    id, kind: 'update', target: 'webui', phase: 'failed', severity: 'warning', persistent: false, requires_acknowledgement: false, actions: [], destination: null,
    title: 'Talaria Web update', message: 'Update cancelled', created_at: '2030-01-01T00:00:00Z', updated_at: '2030-01-01T00:00:01Z', read_at: null, acknowledged_at: null,
    acknowledged_action_id: null, verified_revision: null, verified_version: null, detail: null, unread: false, active: false, requires_interaction: false, can_dismiss: true,
    steps: [], waiting_for_restart: false, presents_dialog: false, dialog_close: 'none',
  }))),
  saveSettings: vi.fn(),
  fetchMcpServers: vi.fn(() => Promise.resolve(contractOutput('mcp.servers', { servers: [] }))),
  fetchMcpTools: vi.fn(() => Promise.resolve(contractOutput('mcp.tools', { tools: [] }))),
  toggleMcpServer: vi.fn(),
  fetchUpdatesSummary: vi.fn(),
  }
})
vi.mock('../toast/toast', () => ({ showToast: vi.fn() }))
import * as api from '../../api/endpoints'
import { showToast } from '../toast/toast'
import { SystemSection } from './SystemSection'
import { AccessSection } from './AccessSection'
import { UpdatesCheckSchema } from '@maudecode/talaria-web-contracts'
import { behindTarget as behind, testQueryClient, updateTarget as target, upToDateTarget } from '../../test/fixtures'
import { passkeysList } from '../../test/responses'

const current = upToDateTarget()

function renderSystem() {
  const qc = testQueryClient()
  render(<QueryClientProvider client={qc}><BootstrapContext.Provider value={DEFAULT_BOOTSTRAP}><SystemSection /></BootstrapContext.Provider></QueryClientProvider>)
  return qc
}

describe('automatic update summaries (TAL-1008)', () => {
  beforeEach(() => { vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ cached: true, webui: current, agent: current }); vi.mocked(api.saveSettings).mockReset() })
  it('defaults on and saves the owner choice', async () => {
    settingsState = { ...SERVER_FIELDS, check_for_updates: true }
    renderSystem()
    const control = await screen.findByRole('switch', { name: 'Summarize updates with AI' })
    expect(control).toBeChecked()
    await userEvent.click(control)
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({ summarize_updates_automatically: false }))
  })
  it('is disabled when update checks are off', async () => {
    settingsState = { ...SERVER_FIELDS, check_for_updates: false }
    renderSystem()
    const control = await screen.findByRole('switch', { name: 'Summarize updates with AI' })
    await waitFor(() => expect(control).toHaveAttribute('aria-disabled', 'true'))
    await userEvent.click(control)
    expect(api.saveSettings).not.toHaveBeenCalled()
  })
})

describe('owner-only update switches (TAL-2160)', () => {
  it('disables Skip Agent updates for a session that cannot manage the server', async () => {
    settingsState = { ...SERVER_FIELDS, check_for_updates: true }
    vi.mocked(api.saveSettings).mockReset()
    const qc = testQueryClient()
    render(<QueryClientProvider client={qc}><BootstrapContext.Provider value={{ ...DEFAULT_BOOTSTRAP, auth: { ...DEFAULT_BOOTSTRAP.auth, can_manage_server: false } }}><SystemSection /></BootstrapContext.Provider></QueryClientProvider>)
    const control = await screen.findByRole('switch', { name: 'Skip Agent updates' })
    expect(control).toHaveAttribute('aria-disabled', 'true')
    await userEvent.click(control)
    expect(api.saveSettings).not.toHaveBeenCalled()
  })
})

describe('SystemSection "Check now"', () => {
  it('keeps the Agent picker on Stable when Web is Experimental', async () => {
    renderSystem()
    expect(await screen.findByRole('combobox', { name: /^web update channel$/i })).toHaveTextContent(/experimental/i)
    expect(screen.getByRole('combobox', { name: /^agent update channel$/i })).toHaveTextContent(/stable/i)
  })

  it('does not label a Web release count as commits', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(UpdatesCheckSchema.parse({ webui: target('release_ready', 'available', { behind: 1, release_based: true, current_version: 'web-v1.2.3', latest_version: 'web-v1.3.0', can_apply: true, target_version: 'web-v1.3.0' }), agent: current }))
    renderSystem()
    expect(await screen.findByText('Talaria Web update available')).toBeInTheDocument()
    // The node names the version once; the status line does not repeat it (TAL-946).
    expect(screen.getAllByText(/web-v1\.3\.0/)).toHaveLength(1)
    expect(screen.queryByText(/1 commits behind/)).not.toBeInTheDocument()
  })

  it.each([false, true])('renders legacy refresh consent and preserves the selected update, accept=%s', async (accept) => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: current, agent: behind(1) })
    vi.mocked(api.applyUpdates).mockResolvedValueOnce({ ok: false, confirmation_required: true, candidate_revision: 'b'.repeat(40), agent_channel: 'stable', refresh_confirmation: { token: 'c'.repeat(32), services: ['synthetic.dashboard'] }, notification_id: '00000000-0000-4000-8000-000000000001' }).mockResolvedValueOnce({ ok: true, verified_revision: 'b'.repeat(40) })
    renderSystem()
    await userEvent.click(await screen.findByRole('button', { name: /update agent/i }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent('synthetic.dashboard')
    expect(dialog).toHaveTextContent('Active dashboard work may be interrupted')
    await userEvent.click(within(dialog).getByRole('button', { name: accept ? 'Refresh and update' : 'Cancel' }))
    if (accept) {
      await waitFor(() => expect(api.applyUpdates).toHaveBeenCalledTimes(2))
      expect(api.applyUpdates).toHaveBeenLastCalledWith('apply', undefined, 'agent', { agent_channel: 'stable', agent_refresh_token: 'c'.repeat(32) })
    } else {
      expect(api.applyUpdates).toHaveBeenCalledTimes(1)
      expect(api.cancelUpdateNotification).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001')
    }
  })

  const interruptOffer = { ok: false, restart_blocked: true, message: 'Cannot update webui while 2 active chat streams are running.', interrupt_confirmation: { token: 'd'.repeat(32), runs: 2, expires_at: '2026-11-08T12:02:00.000Z' }, notification_id: '00000000-0000-4000-8000-000000000002' }

  it.each([false, true])('offers the server\'s Update anyway for a Web update blocked by running chats, accept=%s (TAL-1629)', async (accept) => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: behind(1), agent: current })
    vi.mocked(api.applyUpdates).mockReset().mockResolvedValueOnce(interruptOffer).mockResolvedValueOnce({ ok: true, restart_scheduled: true, notification_id: '00000000-0000-4000-8000-000000000003' })
    renderSystem()
    await userEvent.click(await screen.findByRole('button', { name: /update web/i }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent('2 chats are still running. Updating now stops them and continues them once Talaria Web is back.')
    await userEvent.click(within(dialog).getByRole('button', { name: accept ? 'Update anyway' : 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    if (accept) {
      await waitFor(() => expect(api.applyUpdates).toHaveBeenCalledTimes(2))
      expect(vi.mocked(api.applyUpdates).mock.calls[1]?.slice(2)).toEqual(['webui', { interrupt_token: 'd'.repeat(32) }])
    } else {
      // Cancel sends nothing: no second apply, and the refused update is left as the server recorded it.
      expect(api.applyUpdates).toHaveBeenCalledTimes(1)
      expect(api.cancelUpdateNotification).not.toHaveBeenCalled()
    }
  })

  it('sends a Web confirmation once even when its outcome is lost in transit (TAL-1629)', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: behind(1), agent: current })
    vi.mocked(api.applyUpdates).mockReset().mockResolvedValueOnce(interruptOffer).mockRejectedValueOnce(new ApiError({ kind: 'network', status: 0, path: '/api/updates/apply', message: 'Network error' }))
    renderSystem()
    await userEvent.click(await screen.findByRole('button', { name: /update web/i }))
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Update anyway' }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: /update web/i })).toBeEnabled())
    expect(api.applyUpdates).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('requires confirmation for an unsupported Agent and cancellation never applies it', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: current, agent: behind(4914) })
    vi.mocked(api.applyUpdates).mockResolvedValue({ ok: false, confirmation_required: true, candidate_revision: 'b'.repeat(40), supported_version: '0.21.3', supported_revision: 'a'.repeat(40), agent_channel: 'stable', notification_id: '00000000-0000-4000-8000-000000000001' })
    renderSystem()
    await userEvent.click(await screen.findByRole('button', { name: /update agent/i }))
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('may cause issues')
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent(/SSO|chat/i)
    await userEvent.click(screen.getByRole('button', { name: /cancel/i }))
    expect(api.applyUpdates).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(api.cancelUpdateNotification).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001'))
  })

  it('applies a supported Agent target without a warning or the confirm dialog', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: current, agent: { ...behind(1), support: 'supported', current_support: 'supported', current_support_label: null, unsupported: false } })
    vi.mocked(api.applyUpdates).mockResolvedValue({ ok: true })
    renderSystem()
    await userEvent.click(await screen.findByRole('button', { name: /update agent/i }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenCalledWith('apply', undefined, 'agent', { agent_channel: 'stable' }))
    expect(screen.queryByText(/not officially supported/)).not.toBeInTheDocument()
    expect(screen.queryByText('Not tested with this Talaria')).not.toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('warns from the server support field for an unchecked target and an unchecked installed Agent', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: current, agent: { ...behind(1), support: 'unchecked', support_label: 'Not tested with this Talaria', current_support: 'unchecked', current_support_label: 'Not tested with this Talaria' } })
    vi.mocked(api.applyUpdates).mockResolvedValue({ ok: false, confirmation_required: true, candidate_revision: 'b'.repeat(40), supported_version: '0.21.6', supported_revision: 'a'.repeat(40), agent_channel: 'stable' })
    renderSystem()
    const path = within(await screen.findByRole('region', { name: 'Hermes Agent' }))
    // The target's support label and the installed Agent's note.
    expect(path.getAllByText('Not tested with this Talaria')).toHaveLength(2)
    await userEvent.click(path.getByRole('button', { name: /update agent/i }))
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('may cause issues')
  })

  it('shows the server\'s note for an installed Agent older than the window (TAL-2833)', async () => {
    const note = 'Unsupported: needs v0.23.4–v0.23.6'
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: current, agent: { ...behind(1), support: 'supported', current_support: 'unsupported', current_support_label: note, unsupported: false } })
    renderSystem()
    const path = within(await screen.findByRole('region', { name: 'Hermes Agent' }))
    expect(await path.findByText(note)).toBeInTheDocument()
    expect(path.getByRole('button', { name: /update agent/i })).toBeEnabled()
  })

  it('cancels an unsupported Agent notification when confirmation closes with Escape', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: current, agent: behind(1) })
    vi.mocked(api.applyUpdates).mockResolvedValue({ ok: false, confirmation_required: true, candidate_revision: 'b'.repeat(40), supported_version: '0.21.3', supported_revision: 'a'.repeat(40), agent_channel: 'stable', notification_id: '00000000-0000-4000-8000-000000000001' })
    renderSystem()
    await userEvent.click(await screen.findByRole('button', { name: /update agent/i }))
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(api.cancelUpdateNotification).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001'))
    expect(api.applyUpdates).toHaveBeenCalledTimes(1)
  })

  it('persists the Agent channel independently and acknowledges only the selected revision', async () => {
    settingsState.update_channel = 'stable'
    vi.mocked(api.saveSettings).mockImplementation((patch) => { settingsState = { ...settingsState, ...patch }; return Promise.resolve(settingsState) })
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: current, agent: behind(4914) })
    vi.mocked(api.applyUpdates).mockResolvedValueOnce({ ok: false, confirmation_required: true, candidate_revision: 'b'.repeat(40), supported_version: '0.21.3', supported_revision: 'a'.repeat(40), agent_channel: 'main', notification_id: '00000000-0000-4000-8000-000000000001' }).mockResolvedValueOnce({ ok: true })
    renderSystem()
    await userEvent.click(await screen.findByRole('combobox', { name: /^agent update channel$/i }))
    await userEvent.click(await screen.findByRole('option', { name: /^main$/i }))
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({ agent_update_channel: 'main' }))
    expect(screen.getByRole('combobox', { name: /^web update channel$/i })).toHaveTextContent(/stable/i)
    expect(screen.getByText('Hermes Agent is 4914 commits behind')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /update agent/i }))
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('This Agent version is not officially supported by Talaria and may cause issues.')
    await userEvent.click(screen.getByRole('button', { name: /update anyway/i }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenLastCalledWith('apply', undefined, 'agent', { agent_channel: 'main', confirmed_agent_revision: 'b'.repeat(40) }))
    expect(api.cancelUpdateNotification).not.toHaveBeenCalled()
  })

  it('renders server-owned Agent channels (Stable, Canary, Main) and disables when not selectable (TAL-3125)', async () => {
    settingsState = {
      ...SERVER_FIELDS,
      bot_name: 'Hermes',
      check_for_updates: true,
      update_channel: 'stable',
      agent_update_channel: 'stable',
      agent_update_channels: ['stable', 'canary', 'main'],
      agent_channel_selectable: true,
    }
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: current, agent: current })
    renderSystem()
    const picker = await screen.findByRole('combobox', { name: /^agent update channel$/i })
    expect(picker).toBeEnabled()
    await userEvent.click(picker)
    const options = await screen.findAllByRole('option')
    expect(options.map((el) => el.textContent)).toEqual(['Stable', 'Canary', 'Main'])
    cleanup()

    settingsState = { ...settingsState, agent_channel_selectable: false }
    renderSystem()
    expect(await screen.findByRole('combobox', { name: /^agent update channel$/i })).toBeDisabled()
  })

  beforeEach(() => { settingsState = { ...SERVER_FIELDS, bot_name: 'Hermes', check_for_updates: false, auto_apply_updates: false, update_channel: 'experimental' }; vi.mocked(api.checkUpdatesNow).mockReset(); vi.mocked(api.applyUpdates).mockReset(); vi.mocked(api.cancelUpdateNotification).mockClear(); vi.mocked(api.saveSettings).mockReset(); vi.mocked(showToast).mockReset(); vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ cached: true, webui: current, agent: current }) })

  it('does not call unavailable private release metadata up to date', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(UpdatesCheckSchema.parse({ webui: target('check_failed', 'check_failed', { behind: null, current_sha: null, manual_update: true, error: 'Private release access unavailable', manual_link: true }) }))
    renderSystem()
    expect(await screen.findByText(/update check failed/i)).toBeInTheDocument()
    expect(screen.queryByText(/up to date/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^update web$/i })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /install updates manually/i })).toHaveAttribute('href', 'https://github.com/MaudeCode/talaria/releases')
  })

  it('words availability and offers the action from the server availability field', async () => {
    const webui = target('up_to_date', 'available')
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui })
    renderSystem()
    const web = await screen.findByRole('region', { name: 'Talaria Web' })
    expect(within(web).getByText('Talaria Web update available')).toBeInTheDocument()
    expect(within(web).getByRole('button', { name: 'Update Web' })).toBeEnabled()
  })

  it('keeps the last server status when a poll fails and reports failure only without one', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ cached: true, webui: target('up_to_date', 'up_to_date', {
      latest_release_tag: 'web-exp-v2.0.0', latest_release_tag_distinct: true,
    }) })
    const qc = renderSystem()
    expect(await screen.findByText('Talaria Web is up to date')).toBeInTheDocument()
    vi.mocked(api.fetchUpdatesCheck).mockRejectedValue(new Error('Failed to fetch'))
    await qc.refetchQueries({ queryKey: keys.updates.check })
    expect(qc.getQueryState(keys.updates.check)?.status).toBe('error')
    // React Query notifies on a 0 ms timer; flush it so the failed refetch has rendered, then the last good status stays.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.queryByText(/update check failed/i)).toBeNull()
    expect(screen.getByText('Talaria Web is up to date')).toBeInTheDocument()
    expect(screen.getByText('Latest release tag: web-exp-v2.0.0')).toBeInTheDocument()
    qc.clear()
    renderSystem()
    expect(await screen.findByText('Talaria Web update check failed')).toBeInTheDocument()
  })

  it('does not keep a cached status from another channel when a poll fails', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ channel: 'stable', agent_channel: 'stable', webui: current, agent: current })
    const qc = renderSystem()
    expect(await screen.findByText('Talaria Web is up to date')).toBeInTheDocument()
    vi.mocked(api.fetchUpdatesCheck).mockRejectedValue(new Error('Failed to fetch'))
    await qc.refetchQueries({ queryKey: keys.updates.check })
    expect(await screen.findByText('Talaria Web update check failed')).toBeInTheDocument()
  })

  it.each([current, target('manual', 'on_server', { behind: 1, manual_update: true, manual_link: true }), target('check_failed', 'check_failed', { error: 'Web unavailable', manual_link: true })])('keeps Agent updates independent of Web status %j', async (webui) => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui, agent: behind(1) })
    vi.mocked(api.applyUpdates).mockResolvedValue({ ok: true })
    renderSystem()
    await userEvent.click(await screen.findByRole('button', { name: /update agent/i }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenCalledWith('apply', undefined, 'agent', { agent_channel: 'stable' }))
    expect(screen.queryByRole('button', { name: /^update web$/i })).not.toBeInTheDocument()
  })

  it('keeps the Agent action after applying only the Web update', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: behind(1), agent: behind(1) })
    vi.mocked(api.applyUpdates).mockImplementation(() => {
      vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: current, agent: behind(1) })
      return Promise.resolve({ ok: true })
    })
    renderSystem()
    await userEvent.click(await screen.findByRole('button', { name: /^update web$/i }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenCalledWith('apply', 'experimental', 'webui', {}))
    await screen.findByText('Talaria Web is up to date')
    await userEvent.click(screen.getByRole('button', { name: /update agent/i }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenLastCalledWith('apply', undefined, 'agent', { agent_channel: 'stable' }))
  })

  it('keeps the repair action available when source is current but provenance is pending', async () => {
    const source = 'a'.repeat(40)
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(UpdatesCheckSchema.parse({
      webui: target('finish', 'available', { behind: 0, metadata_repair: true, current_sha: source, latest_sha: source, can_apply: true }), agent: current,
    }))
    vi.mocked(api.applyUpdates).mockImplementation(() => {
      vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(UpdatesCheckSchema.parse({ webui: target('up_to_date', 'up_to_date', { behind: 0, metadata_repair: false }), agent: current }))
      return Promise.resolve({ message: 'Release metadata repaired' })
    })
    renderSystem()
    await userEvent.click(await screen.findByRole('button', { name: /finish update/i }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenCalledWith('apply', 'experimental', 'webui', {}))
    await screen.findByText('Talaria Web is up to date')
    expect(screen.queryByRole('button', { name: /finish update/i })).not.toBeInTheDocument()
  })

  it('explains why a dirty checkout cannot update automatically', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: target('local_changes', 'on_server', { behind: 1, dirty: true, manual_update: true, manual_link: true }), agent: current })
    renderSystem()
    expect(await screen.findByText('Local changes block Talaria Web updates')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^update web$/i })).not.toBeInTheDocument()
  })

  it('runs one forced POST check, shows Checking… while pending, and renders the fresh result', async () => {
    let resolve!: (v: unknown) => void
    vi.mocked(api.checkUpdatesNow).mockImplementation(() => new Promise((r) => { resolve = r as typeof resolve }))
    const qc = renderSystem()
    expect(await screen.findByText('Talaria Web is up to date')).toBeInTheDocument()
    const button = screen.getByRole('button', { name: /^check web and agent now$/i })
    await userEvent.click(button)
    expect(await screen.findByRole('button', { name: /checking/i })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: /checking/i }))
    expect(api.checkUpdatesNow).toHaveBeenCalledTimes(1)
    expect(api.checkUpdatesNow).toHaveBeenCalledWith('experimental', 'stable')
    expect(api.fetchUpdatesCheck).toHaveBeenCalledTimes(1)
    const fresh = { cached: false, webui: behind(3), agent: behind(1) }
    resolve(fresh)
    expect(await screen.findByRole('button', { name: /^check web and agent now$/i })).toBeEnabled()
    expect(qc.getQueryData(keys.updates.check)).toEqual(fresh)
    expect(screen.getByText('Talaria Web is 3 commits behind')).toBeInTheDocument()
    expect(screen.getByText('Hermes Agent is 1 commit behind')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^update web$/i })).toBeInTheDocument()
  })

  it('waits for in-flight settings saves, then checks with the channel that actually persisted', async () => {
    // Saves stay pending until released; each release persists its patch the way the server would.
    const saves: (() => void)[] = []
    vi.mocked(api.saveSettings).mockImplementation((patch) => new Promise((r) => { saves.push(() => { settingsState = { ...settingsState, ...patch }; r(settingsState) }) }))
    vi.mocked(api.checkUpdatesNow).mockResolvedValue({ cached: false })
    renderSystem()
    await screen.findByText('Talaria Web is up to date')
    const trigger = screen.getByRole('combobox', { name: /^web update channel$/i })
    expect(trigger).toHaveTextContent(/experimental/i)
    await userEvent.click(trigger)
    await userEvent.click(await screen.findByRole('option', { name: /stable/i }))
    expect(trigger).toHaveTextContent(/stable/i)
    await userEvent.click(screen.getByRole('switch', { name: /skip agent updates/i }))
    expect(trigger).toHaveTextContent(/stable/i)
    await userEvent.click(screen.getByRole('button', { name: /^check web (and agent )?now$/i }))
    expect(screen.getByRole('button', { name: /checking/i })).toBeDisabled()
    // Both saves are held: the check waits behind them.
    await waitFor(() => expect(saves).toHaveLength(2))
    await act(async () => { await Promise.resolve() })
    expect(api.checkUpdatesNow).not.toHaveBeenCalled()
    saves[0]!()
    saves[1]!()
    await waitFor(() => expect(api.checkUpdatesNow).toHaveBeenCalledWith('stable', 'stable'))
    expect(api.checkUpdatesNow).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('button', { name: /^check web (and agent )?now$/i })).toBeEnabled()
    expect(trigger).toHaveTextContent(/stable/i)
  })

  it('selects Experimental and uses it for the existing check and Web update actions', async () => {
    settingsState.update_channel = 'stable'
    vi.mocked(api.saveSettings).mockImplementation((patch) => {
      settingsState = { ...settingsState, ...patch }
      return Promise.resolve(settingsState)
    })
    vi.mocked(api.checkUpdatesNow).mockResolvedValue({ cached: false, webui: target('commits_behind', 'available', { behind: 1, branch: 'origin/main', can_apply: true }) })
    vi.mocked(api.applyUpdates).mockResolvedValue({ ok: true, restart_scheduled: true })
    renderSystem()
    await screen.findByText('Talaria Web is up to date')
    await userEvent.click(screen.getByRole('combobox', { name: /^web update channel$/i }))
    const experimental = await screen.findByRole('option', { name: /experimental/i })
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Stable', 'Nightly', 'Experimental'])
    await userEvent.click(experimental)
    await userEvent.click(screen.getByRole('button', { name: /^check web and agent now$/i }))
    await waitFor(() => expect(api.checkUpdatesNow).toHaveBeenCalledWith('experimental', 'stable'))
    await userEvent.click(await screen.findByRole('button', { name: /^update web$/i }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenCalledWith('apply', 'experimental', 'webui', {}))
  })

  // TAL-2270: continuing interrupted chats is off until the owner turns it on, like automatic updates.
  it.each([
    ['auto_apply_updates', /install web updates automatically/i],
    ['continue_interrupted_chats', /continue interrupted chats/i],
  ] as const)('persists the opt-in %s switch', async (key, name) => {
    settingsState.check_for_updates = true
    vi.mocked(api.saveSettings).mockResolvedValue({ ...settingsState, [key]: true })
    renderSystem()
    const toggle = await screen.findByRole('switch', { name })
    expect(toggle).not.toBeChecked()
    await userEvent.click(toggle)
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({ [key]: true }))
  })

  it('offers the normal apply action for a direct global npm Stable update', async () => {
    settingsState.update_channel = 'stable'
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: target('commits_behind', 'available', { behind: 1, no_git: true, install_kind: 'npm', manual_update: false, can_apply: true }), agent: current })
    vi.mocked(api.applyUpdates).mockResolvedValue({ ok: true, restart_scheduled: true })
    renderSystem()
    await userEvent.click(await screen.findByRole('button', { name: /^update web$/i }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenCalledWith('apply', 'stable', 'webui', {}))
  })

  it('keeps Experimental up to date when newer repository commits do not affect Web', async () => {
    settingsState.update_channel = 'experimental'
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(UpdatesCheckSchema.parse({ webui: target('up_to_date', 'up_to_date', {
      channel: 'experimental', branch: 'origin/main', behind: 0, metadata_repair: false,
      current_sha: 'a'.repeat(40), latest_sha: 'b'.repeat(40),
    }) }))
    renderSystem()
    expect(await screen.findByText('Talaria Web is up to date')).toBeInTheDocument()
    expect(screen.queryByText(/latest release tag/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^update web$/i })).not.toBeInTheDocument()
  })

  it('restores the control and toasts the error when the forced check fails', async () => {
    vi.mocked(api.checkUpdatesNow).mockRejectedValue(new Error('git fetch failed'))
    const qc = renderSystem()
    await screen.findByText('Talaria Web is up to date')
    const before = qc.getQueryData(keys.updates.check)
    await userEvent.click(screen.getByRole('button', { name: /^check web and agent now$/i }))
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('git fetch failed', 4000, 'error'))
    expect(screen.getByRole('button', { name: /^check web and agent now$/i })).toBeEnabled()
    expect(qc.getQueryData(keys.updates.check)).toEqual(before)
  })
})

describe('SystemSection update paths', () => {
  beforeEach(() => { settingsState = { ...SERVER_FIELDS, bot_name: 'Hermes', check_for_updates: true, update_channel: 'stable', agent_update_channel: 'stable' }; vi.mocked(api.applyUpdates).mockReset(); vi.mocked(api.fetchUpdatesSummary).mockReset() })
  const path = (name: string) => screen.getByRole('region', { name })

  it('shows the tag at its own component and renders a target version only once', async () => {
    const tag = 'v2.0.0'
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(UpdatesCheckSchema.parse({
      webui: target('release_ready', 'available', { ...behind(1), latest_release_tag: tag, latest_release_tag_distinct: false, target_version: tag }),
      agent: target('commits_behind', 'available', { ...behind(2), latest_release_tag: tag, latest_release_tag_distinct: true }),
    }))
    renderSystem()
    await screen.findByText('Hermes Agent is 2 commits behind')
    const web = within(path('Talaria Web'))
    const agent = within(path('Hermes Agent'))
    expect(web.getAllByText(new RegExp(tag.replaceAll('.', '\\.')))).toHaveLength(1)
    expect(agent.getByText(`Latest release tag: ${tag}`)).toBeInTheDocument()
    expect(agent.getByRole('button', { name: 'Update Agent' })).toBeEnabled()
  })

  it('replaces the Agent release tag after changing only the Agent channel', async () => {
    const webui = target('manual', 'on_server', { latest_release_tag: 'web-v2.0.0', latest_release_tag_distinct: true })
    vi.mocked(api.saveSettings).mockImplementation((patch) => { settingsState = { ...settingsState, ...patch }; return Promise.resolve(settingsState) })
    vi.mocked(api.fetchUpdatesCheck).mockImplementation(() => {
      const mainTrack = settingsState.agent_update_channel === 'main'
      return Promise.resolve({ webui, agent: target('up_to_date', 'up_to_date', {
        latest_release_tag: mainTrack ? 'v3.0.0' : 'v2.0.0', latest_release_tag_distinct: true,
      }) })
    })
    renderSystem()
    const agent = within(await screen.findByRole('region', { name: 'Hermes Agent' }))
    expect(await agent.findByText('Latest release tag: v2.0.0')).toBeInTheDocument()
    await userEvent.click(agent.getByRole('combobox', { name: 'Agent update channel' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Main' }))
    expect(await agent.findByText('Latest release tag: v3.0.0')).toBeInTheDocument()
    expect(agent.queryByText('Latest release tag: v2.0.0')).not.toBeInTheDocument()
    expect(within(path('Talaria Web')).getByText('Latest release tag: web-v2.0.0')).toBeInTheDocument()
  })

  it('uses decorative Talaria logos for Web updates and health while keeping the Agent icons (TAL-2264)', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: current, agent: current })
    renderSystem()
    const health = await screen.findByRole('region', { name: 'Health' })
    for (const name of ['Talaria Web', 'Hermes Agent']) {
      const heading = within(path(name)).getByText(name, { exact: true })
      const healthRow = within(health).getByText(name, { exact: true }).parentElement!.parentElement!
      for (const row of [heading, healthRow]) {
        const icon = row.querySelector('[data-row-icon]')
        expect(icon).toHaveAttribute('aria-hidden', 'true')
        expect(icon).toHaveClass('shrink-0', 'text-muted')
        if (name === 'Talaria Web') {
          expect(icon).toHaveStyle({ width: '18px', height: '18px' })
          expect((icon as HTMLElement).style.backgroundColor.toLowerCase()).toBe('currentcolor')
          expect((icon as HTMLElement).style.maskImage).toContain('/static/brand/brandmark.svg')
        } else {
          expect(icon).toHaveClass('lucide-bot')
          expect(icon).toHaveAttribute('width', '18')
          expect(icon).toHaveAttribute('stroke-width', '1.75')
        }
      }
    }
  })

  it('names the Stable Agent release instead of a Git commit distance', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(UpdatesCheckSchema.parse({ webui: current, agent: target('release_ready', 'available', { behind: 4914, release_based: true, current_version: 'v2026.9.21', latest_version: 'v2026.10.1', can_apply: true, target_version: 'v2026.10.1' }) }))
    renderSystem()
    await screen.findByRole('button', { name: /update agent/i })
    expect(screen.queryByText(/commits? behind/i)).not.toBeInTheDocument()
    expect(screen.getByText('Hermes Agent update available')).toBeInTheDocument()
    expect(screen.getByText('v2026.10.1')).toBeInTheDocument()
  })

  it('says when the installed Stable release cannot be verified', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(UpdatesCheckSchema.parse({ webui: current, agent: target('release_ready', 'available', { behind: 12, release_based: true, current_version: 'abcdef012345', latest_version: 'v2026.10.1', can_apply: true, installed_unverified: true, target_version: 'v2026.10.1' }) }))
    renderSystem()
    const agent = await screen.findByRole('region', { name: 'Hermes Agent' })
    expect(await within(agent).findByText('Hermes Agent update available')).toBeInTheDocument()
    expect(within(agent).getByText('The installed release could not be verified.')).toBeInTheDocument()
  })

  it('keeps each status, link, and action inside its own path', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(UpdatesCheckSchema.parse({ webui: target('check_failed', 'check_failed', { behind: null, manual_update: true, error: 'GitHub answered 404', manual_link: true }), agent: behind(3) }))
    renderSystem()
    const agentButton = await screen.findByRole('button', { name: /update agent/i })
    expect(path('Hermes Agent')).toContainElement(agentButton)
    expect(within(path('Hermes Agent')).getByText('Hermes Agent is 3 commits behind')).toBeInTheDocument()
    expect(within(path('Talaria Web')).getByText('Talaria Web update check failed')).toBeInTheDocument()
    expect(within(path('Talaria Web')).getByRole('link', { name: /install updates manually/i })).toBeInTheDocument()
    // TAL-2140: the update switches sit in the Updates group, never inside a path.
    expect(within(path('Talaria Web')).queryByRole('switch')).toBeNull()
    expect(within(path('Hermes Agent')).queryByRole('switch')).toBeNull()
    expect(within(path('Hermes Agent')).queryByText(/Talaria Web/)).not.toBeInTheDocument()
    expect(within(path('Talaria Web')).queryByText(/Hermes Agent/)).not.toBeInTheDocument()
  })

  it.each([{ n: 0, status: 'Hermes Agent is up to date' }, { n: 2, status: 'Hermes Agent is 2 commits behind' }])('does not block a dirty Agent checkout, which updates through a stash (behind $n)', async ({ n, status }) => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(UpdatesCheckSchema.parse({ webui: current, agent: n ? target('commits_behind', 'available', { behind: n, dirty: true, can_apply: true }) : target('up_to_date', 'up_to_date', { behind: 0, dirty: true }) }))
    renderSystem()
    const agent = await screen.findByRole('region', { name: 'Hermes Agent' })
    expect(within(agent).queryByText(/local changes/i)).not.toBeInTheDocument()
    expect(within(agent).getByText(status)).toBeInTheDocument()
  })

  it('shows a manual install that is ahead of its channel without calling it up to date', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(UpdatesCheckSchema.parse({ webui: target('manual', 'on_server', { behind: 0, manual_update: true, install_kind: 'npm', message: 'This npm installation is ahead of the selected Stable release.' }), agent: current }))
    renderSystem()
    const web = await screen.findByRole('region', { name: 'Talaria Web' })
    expect(await within(web).findByText('Talaria Web is updated manually')).toBeInTheDocument()
    expect(within(web).getByText('This npm installation is ahead of the selected Stable release.')).toBeInTheDocument()
    // TAL-2182: an up-to-date path is one node holding Installed, the version and its status.
    const agent = path('Hermes Agent')
    expect(within(agent).getAllByRole('listitem')).toHaveLength(1)
    expect(within(within(agent).getByRole('listitem')).getByText('Hermes Agent is up to date')).toBeInTheDocument()
  })

  it('reports disabled checks for both components', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ disabled: true, webui: target('off', 'off'), agent: target('off', 'off') })
    renderSystem()
    expect(await screen.findByText('Talaria Web is not being checked for updates')).toBeInTheDocument()
    expect(screen.getByText('Hermes Agent is not being checked for updates')).toBeInTheDocument()
  })

  it('shows each path as checking, not unavailable, while the first update check is pending', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockImplementation(() => new Promise(() => undefined))
    renderSystem()
    expect(await screen.findByText('Checking Talaria Web for updates…')).toBeInTheDocument()
    expect(screen.getByText('Checking Hermes Agent for updates…')).toBeInTheDocument()
    expect(screen.queryByText(/update status is unavailable/i)).not.toBeInTheDocument()
  })

  it('summarizes an update with AI in a dialog, fetched only after the click and sending only the target', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: current, agent: target('release_ready', 'available', { behind: 3, can_apply: true, summary_available: true, current_version: 'v2026.9.24', target_version: 'v0.21.7' }) })
    vi.mocked(api.fetchUpdatesSummary).mockResolvedValue({ ok: true, target: 'agent', current_version: 'v2026.9.24', target_version: 'v0.21.7', summary: '', generated_by: 'llm', source: 'release_notes', cached: false, summary_sections: [{ title: "What you'll notice", items: ['Chats load faster.'] }, { title: 'Worth knowing', items: ['Two releases are combined here.'] }] })
    renderSystem()
    const path = await screen.findByRole('region', { name: 'Hermes Agent' })
    expect(within(screen.getByRole('region', { name: 'Talaria Web' })).queryByRole('button', { name: 'Summarize with AI' })).not.toBeInTheDocument()
    // The check has rendered the action; nothing read the summary to draw it.
    expect(await within(path).findByRole('button', { name: 'Summarize with AI' })).toBeInTheDocument()
    expect(api.fetchUpdatesSummary).not.toHaveBeenCalled()
    await userEvent.click(within(path).getByRole('button', { name: 'Summarize with AI' }))
    const dialog = await screen.findByRole('dialog', { name: "What's new in Hermes Agent" })
    expect(await within(dialog).findByText("What you'll notice")).toBeInTheDocument()
    expect(within(dialog).getByText('v2026.9.24 → v0.21.7')).toBeInTheDocument()
    expect(within(dialog).getByText('Chats load faster.')).toBeInTheDocument()
    expect(within(dialog).getByText('Two releases are combined here.')).toBeInTheDocument()
    expect(api.fetchUpdatesSummary).toHaveBeenCalledTimes(1)
    expect(api.fetchUpdatesSummary).toHaveBeenCalledWith('agent')
  })

  it('offers Retry after a failed summary and shows no button when the server offers none', async () => {
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ webui: behind(2), agent: target('commits_behind', 'available', { behind: 3, can_apply: true }) })
    vi.mocked(api.fetchUpdatesSummary).mockRejectedValueOnce(new Error('model unavailable')).mockResolvedValueOnce({ ok: true, target: 'webui', current_version: null, target_version: null, summary: '', generated_by: 'fallback', source: 'commits', cached: false, summary_sections: [{ title: 'About this update', items: ['Talaria Web has 2 updates available. The summary could not be generated; try again later.'] }] })
    renderSystem()
    const web = await screen.findByRole('region', { name: 'Talaria Web' })
    expect(within(screen.getByRole('region', { name: 'Hermes Agent' })).queryByRole('button', { name: 'Summarize with AI' })).not.toBeInTheDocument()
    await userEvent.click(within(web).getByRole('button', { name: 'Summarize with AI' }))
    const dialog = await screen.findByRole('dialog', { name: "What's new in Talaria Web" })
    expect(await within(dialog).findByText("Couldn't summarize what's new.")).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Retry' }))
    expect(await within(dialog).findByText('Talaria Web has 2 updates available. The summary could not be generated; try again later.')).toBeInTheDocument()
    expect(api.fetchUpdatesSummary).toHaveBeenCalledTimes(2)
    expect(api.fetchUpdatesSummary).toHaveBeenLastCalledWith('webui')
  })

})

describe('SystemSection version list (TAL-946)', () => {
  /** The shared fixture is the server's own view: Web 1.16.0 → 1.19.0 with two releases between, Agent v2026.9.24 → v0.21.7 with v0.21.6 between. */
  const fixture = () => UpdatesCheckSchema.parse(JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/updates-check.json'), 'utf8')))
  beforeEach(() => {
    settingsState = { ...SERVER_FIELDS, bot_name: 'Hermes', check_for_updates: true, update_channel: 'stable', agent_update_channel: 'stable' }
    vi.mocked(api.applyUpdates).mockReset()
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(fixture())
  })
  const path = async (name: string) => within(await screen.findByRole('region', { name }))

  it('folds older releases behind one node and installs the chosen Agent version', async () => {
    vi.mocked(api.applyUpdates).mockResolvedValue({ ok: true })
    renderSystem()
    const agent = await path('Hermes Agent')
    const more = await agent.findByRole('button', { name: '1 more version' })
    expect(more).toHaveAttribute('aria-expanded', 'false')
    expect(agent.queryByText('v0.21.6')).not.toBeInTheDocument()
    expect(agent.getByText('v0.21.7')).toBeInTheDocument()
    expect(agent.getByText('Not tested with this Talaria')).toBeInTheDocument()
    expect(agent.queryByText(/not officially supported/)).not.toBeInTheDocument()
    await userEvent.click(more)
    expect(more).toHaveAttribute('aria-expanded', 'true')
    expect(agent.getByText('v0.21.6')).toBeInTheDocument()
    expect(agent.getByText('Supported')).toBeInTheDocument()
    await userEvent.click(agent.getByRole('button', { name: 'Install v0.21.6' }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenCalledWith('apply', undefined, 'agent', { agent_channel: 'stable', version: 'v0.21.6' }))
  })

  it('lists every folded Web release oldest first and installs the chosen one', async () => {
    vi.mocked(api.applyUpdates).mockResolvedValue({ ok: true })
    renderSystem()
    const web = await path('Talaria Web')
    await userEvent.click(await web.findByRole('button', { name: '2 more versions' }))
    const installs = web.getAllByRole('button', { name: /^Install / })
    expect(installs.map((button) => button.getAttribute('aria-label'))).toEqual(['Install web-v1.17.0', 'Install web-v1.18.0'])
    await userEvent.click(installs[1]!)
    await waitFor(() => expect(api.applyUpdates).toHaveBeenCalledWith('apply', 'stable', 'webui', { version: '1.18.0' }))
  })

  it('confirms an unchecked intermediate Agent release and re-sends the same version', async () => {
    const data = fixture()
    data.agent!.versions[1] = { ...data.agent!.versions[1]!, support: 'unchecked', support_label: 'Not tested with this Talaria' }
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(data)
    vi.mocked(api.applyUpdates).mockResolvedValueOnce({ ok: false, confirmation_required: true, candidate_revision: '8'.repeat(40), supported_version: '0.21.5', supported_revision: 'a'.repeat(40), agent_channel: 'stable' }).mockResolvedValueOnce({ ok: true })
    renderSystem()
    const agent = await path('Hermes Agent')
    await userEvent.click(await agent.findByRole('button', { name: '1 more version' }))
    await userEvent.click(agent.getByRole('button', { name: 'Install v0.21.6' }))
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('may cause issues')
    await userEvent.click(screen.getByRole('button', { name: /update anyway/i }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenLastCalledWith('apply', undefined, 'agent', { agent_channel: 'stable', confirmed_agent_revision: '8'.repeat(40), version: 'v0.21.6' }))
  })

  it('puts Update first and Summarize beside it in one row, only on the newest node', async () => {
    renderSystem()
    for (const [name, label] of [['Talaria Web', 'Update Web'], ['Hermes Agent', 'Update Agent']] as const) {
      const region = await path(name)
      const update = await region.findByRole('button', { name: label })
      const row = update.parentElement!
      expect(within(row).getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([label, 'Summarize with AI'])

      expect(getComputedStyle(row).display === 'flex' || row.className.includes('flex')).toBe(true)
      await userEvent.click(region.getByRole('button', { name: /more version/ }))
      expect(region.getAllByRole('button', { name: 'Summarize with AI' })).toHaveLength(1)
    }
  })
})

describe('SystemSection Web versions and the installed Agent (TAL-2836)', () => {
  /** The server's view where Web 1.19.0 needs a newer Agent, 1.18.0 keeps it (served unfolded) and 1.17.0 folds. */
  const fixture = () => UpdatesCheckSchema.parse(JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/web-update-agent-boundary.json'), 'utf8')))
  const message = 'Talaria Web 1.19.0 needs Hermes Agent v0.23.4–v0.23.6, and this server runs Hermes Agent v0.23.1. Update the Agent first, or update anyway.'
  const refusal = { ok: false, confirmation_required: true, message, notification_id: '00000000-0000-4000-8000-000000000002',
    agent_support_confirmation: { version: '1.19.0', installed_agent_version: '0.23.1', supported_range: 'v0.23.4–v0.23.6', message } }
  beforeEach(() => {
    settingsState = { ...SERVER_FIELDS, bot_name: 'Hermes', check_for_updates: true, update_channel: 'stable', agent_update_channel: 'stable' }
    vi.mocked(api.applyUpdates).mockReset()
    vi.mocked(api.cancelUpdateNotification).mockClear()
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(fixture())
  })
  const web = async () => within(await screen.findByRole('region', { name: 'Talaria Web' }))

  it('shows the server label on the newest Web version that drops the installed Agent, with a warning', async () => {
    renderSystem()
    const label = await (await web()).findByTitle('Needs Agent v0.23.4–v0.23.6')
    expect(label).toHaveTextContent('Needs Agent v0.23.4–v0.23.6')
  })

  it('shows the newest Web version that keeps the installed Agent unfolded and installs it by version', async () => {
    vi.mocked(api.applyUpdates).mockResolvedValue({ ok: true })
    renderSystem()
    const path = await web()
    expect(await path.findByRole('button', { name: '1 more version' })).toHaveAttribute('aria-expanded', 'false')
    expect(path.queryByText('web-v1.17.0')).not.toBeInTheDocument()
    await userEvent.click(path.getByRole('button', { name: 'Install web-v1.18.0' }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenCalledWith('apply', 'stable', 'webui', { version: '1.18.0' }))
  })

  it('shows a Web version the server has not tested with the installed Agent without a warning', async () => {
    const data = fixture()
    const unchecked = { agent_support: 'unchecked' as const, agent_support_label: 'Not tested with your Agent' }
    data.webui = { ...data.webui!, ...unchecked, agent_compatible_ref: null, versions: data.webui!.versions.map((v) => (v.latest ? { ...v, ...unchecked } : v)) }
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue(data)
    renderSystem()
    const path = await web()
    expect(await path.findByText('Not tested with your Agent')).toBeVisible()
    expect(path.queryByTitle('Not tested with your Agent')).not.toBeInTheDocument()
  })

  it('confirms a Web update that drops the installed Agent with the server message and resends its version', async () => {
    vi.mocked(api.applyUpdates).mockResolvedValueOnce(refusal).mockResolvedValueOnce({ ok: true })
    renderSystem()
    await userEvent.click(await (await web()).findByRole('button', { name: 'Update Web' }))
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(message)
    await userEvent.click(screen.getByRole('button', { name: 'Update anyway' }))
    await waitFor(() => expect(api.applyUpdates).toHaveBeenLastCalledWith('apply', 'stable', 'webui', { confirmed_web_version: '1.19.0' }))
    expect(api.cancelUpdateNotification).not.toHaveBeenCalled()
  })

  it('cancelling a Web update that drops the installed Agent sends nothing more and withdraws its notice', async () => {
    vi.mocked(api.applyUpdates).mockResolvedValue(refusal)
    renderSystem()
    await userEvent.click(await (await web()).findByRole('button', { name: 'Update Web' }))
    await screen.findByRole('alertdialog')
    await userEvent.click(screen.getByRole('button', { name: /cancel/i }))
    expect(api.applyUpdates).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(api.cancelUpdateNotification).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000002'))
  })
})

describe('Access passkeys (TAL-1179)', () => {
  it('removes a deleted passkey at once and restores it with the error on refusal', async () => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.passkeysList).mockResolvedValue(passkeysList(['k1', 'Laptop'], ['k2', 'Phone']))
    vi.mocked(api.passkeyDelete).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    const qc = testQueryClient()
    const bootstrap = { ...DEFAULT_BOOTSTRAP, auth: { ...DEFAULT_BOOTSTRAP.auth, passkey_feature_flag: true } }
    render(<QueryClientProvider client={qc}><BootstrapContext.Provider value={bootstrap}><AccessSection /></BootstrapContext.Provider></QueryClientProvider>)
    await screen.findByText('Laptop')
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]!)
    expect(api.passkeyDelete).toHaveBeenCalledWith('k1')
    expect(screen.queryByText('Laptop')).toBeNull()
    expect(screen.getByText('Phone')).toBeInTheDocument()
    refuse(new ApiError({ kind: 'http', status: 403, path: '/x', message: 'Last passkey' }))
    expect(await screen.findByText('Laptop')).toBeInTheDocument()
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('Last passkey'), expect.any(Number), 'error')
  })
})

describe('Gateway restart capability (TAL-1627)', () => {
  beforeEach(() => { settingsState = { ...SERVER_FIELDS }; vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ cached: true, webui: current, agent: current }) })
  const restartButton = () => screen.queryByRole('button', { name: 'Restart agent' })
  const why = () => screen.findByRole('button', { name: 'Why restart is unavailable' })

  it('offers restart only when the server says Talaria controls the Gateway, and rereads it after a refusal', async () => {
    vi.mocked(api.fetchAgentHealth).mockResolvedValue({ alive: true, display_state: 'ok', display_reason: null, gateway_lifecycle: { managed: false, reason: 'external_gateway', start_command: null } })
    vi.mocked(api.fetchAgentHealth).mockResolvedValueOnce({ alive: true, display_state: 'ok', gateway_lifecycle: { managed: true, reason: 'local_gateway', start_command: null } })
    vi.mocked(api.restartAgent).mockRejectedValueOnce(new ApiError({ kind: 'http', status: 409, path: '/api/health/restart', message: 'This Gateway is managed outside Talaria. Start, stop, or restart it where it runs.' }))
    renderSystem()
    await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    await waitFor(() => { expect(restartButton()).toBeNull() })
    await userEvent.click(await why())
    expect(await screen.findByText('This gateway runs outside Talaria. Start, stop, or restart it where it runs.')).toBeInTheDocument()
    expect(screen.getAllByText('Running normally')).toHaveLength(2)
  })

  it('shows the server\'s start command for a stopped unproven loopback Gateway', async () => {
    vi.mocked(api.fetchAgentHealth).mockResolvedValue({ alive: false, display_state: 'error', details: { reason: 'remote_gateway_unreachable' }, gateway_lifecycle: { managed: false, reason: 'local_gateway_unproven', start_command: 'hermes --profile work gateway start' } })
    renderSystem()
    await userEvent.click(await why())
    expect(await screen.findByText('hermes --profile work gateway start')).toBeInTheDocument()
    expect(restartButton()).toBeNull()
  })

  it.each([
    ['unverified', { managed: false, reason: 'unverified', start_command: null }],
    ['a running unproven Gateway', { managed: false, reason: 'local_gateway_unproven', start_command: null }],
  ] as const)('%s reads as unconfirmed', async (_name, lifecycle) => {
    vi.mocked(api.fetchAgentHealth).mockResolvedValue({ alive: true, display_state: 'ok', gateway_lifecycle: lifecycle })
    renderSystem()
    await userEvent.click(await why())
    expect(await screen.findByText('Talaria could not confirm that it runs this gateway.')).toBeInTheDocument()
  })

})

describe('Health, disk and Agent figure from server fields (TAL-2162)', () => {
  beforeEach(() => { settingsState = { ...SERVER_FIELDS } })
  /** The Health group's dots in row order: Talaria Web, then Hermes Agent. */
  const dot = async (name: 'Talaria Web' | 'Hermes Agent') => (await screen.findByRole('region', { name: 'Health' })).querySelectorAll<HTMLElement>('[data-status]')[name === 'Talaria Web' ? 0 : 1]!
  const figureTone = (id: string) => document.querySelector(`[data-stat="${id}"] [data-figure-tone]`)?.getAttribute('data-figure-tone') ?? null
  const fill = () => (screen.getByRole('meter', { name: /Server disk/ }).firstElementChild as HTMLElement).className

  it.each([
    [{ display_state: 'ok', display_reason: null }, 'ok', 'Running normally'],
    [{ display_state: 'warning', display_reason: 'Metrics unavailable: disk' }, 'warning', 'Metrics unavailable: disk'],
    [{ display_state: 'error', display_reason: 'Metrics unavailable' }, 'error', 'Metrics unavailable'],
  ] as const)('the Web row renders %o', async (fields, state, text) => {
    vi.mocked(api.fetchSystemHealth).mockResolvedValue({ status: 'whatever', ...fields })
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ cached: true, webui: current, agent: current })
    renderSystem()
    await waitFor(async () => { const el = await dot('Talaria Web'); expect(el.dataset.status).toBe(state); expect(el).toHaveTextContent(text) })
  })

  it.each([
    [{ alive: true, display_state: 'ok', display_reason: null }, 'ok', 'Running normally'],
    [{ alive: false, display_state: 'error', display_reason: 'remote_gateway_unreachable' }, 'error', 'remote_gateway_unreachable'],
    [{ alive: false, display_state: 'error', display_reason: null }, 'error', 'Not responding'],
    [{ alive: null, display_state: 'idle', display_reason: 'starting' }, 'idle', 'starting'],
  ] as const)('the Agent row renders %o', async (fields, state, text) => {
    vi.mocked(api.fetchAgentHealth).mockResolvedValue({ ...fields, gateway_lifecycle: { managed: true, reason: 'local_gateway', start_command: null } as const })
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ cached: true, webui: current, agent: current })
    renderSystem()
    await waitFor(async () => { const el = await dot('Hermes Agent'); expect(el.dataset.status).toBe(state); expect(el).toHaveTextContent(text) })
  })

  it.each([
    ['healthy', 'bg-accent', null],
    ['warning', 'bg-warning', 'warning'],
    ['critical', 'bg-error', 'error'],
  ] as const)('a %s disk fills the meter and tones both disk figures from the server level', async (level, cls, tone) => {
    vi.mocked(api.fetchSystemHealth).mockResolvedValue({ status: 'ok', display_state: 'ok', display_reason: null, disk: { percent: 90, display_level: level } })
    renderSystem()
    await waitFor(() => { expect(fill()).toContain(cls) })
    expect(figureTone('disk')).toBe(tone)
    expect(document.querySelector('[data-disk] [data-figure-tone]')?.getAttribute('data-figure-tone') ?? null).toBe(tone)
  })

  it('tones the Agent figure only from the server figure_tone', async () => {
    vi.mocked(api.fetchAgentHealth).mockResolvedValue({ alive: false, display_state: 'error', display_reason: null, gateway_lifecycle: { managed: true, reason: 'local_gateway', start_command: null } as const })
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ cached: true, webui: current, agent: { ...behind(2), figure_tone: null } })
    renderSystem()
    await screen.findByText('Not responding')
    expect(figureTone('agent')).toBeNull()
    vi.mocked(api.fetchUpdatesCheck).mockResolvedValue({ cached: true, webui: current, agent: { ...current, figure_tone: 'warning' } })
    cleanup(); renderSystem()
    await waitFor(() => { expect(figureTone('agent')).toBe('warning') })
  })

})
