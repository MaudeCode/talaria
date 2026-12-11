import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, expect, it, vi } from 'vitest'
import * as api from '../../api/endpoints'
import { PluginsSection } from './PluginsSection'
import { deferred, testQueryClient } from '../../test/fixtures'

const state = vi.hoisted(() => ({ context: {} }))
vi.mock('../../stream/connection', () => ({ getStreamContext: () => state.context, useStreamContext: () => state.context }))
vi.mock(import('../../api/endpoints'), () => ({ fetchPlugins: vi.fn(), fetchPluginCatalog: vi.fn(), installPlugin: vi.fn() }))
vi.mock('../toast/toast', () => ({ showToast: vi.fn() }))
const entry = { name: 'probe', title: 'Probe', description: 'Synthetic plugin', repo: 'https://example.invalid/probe', sha: 'a'.repeat(40), tier: 'verified', category: 'tools', requirements: ['Environment: SYNTHETIC_KEY'], installed_key: null, installed_sha: null, can_install: true, refusal: null, can_update: false }
beforeEach(() => {
  vi.resetAllMocks()
  state.context = {}
  vi.mocked(api.fetchPlugins).mockResolvedValue({ plugins: [], total: 0, empty: true, read_only: false })
  vi.mocked(api.fetchPluginCatalog).mockResolvedValue({ supported: true, read_only: false, entries: [entry], total: 1, next_offset: null })
})
async function setup(installAvailable = true) {
  const qc = testQueryClient()
  render(<QueryClientProvider client={qc}><PluginsSection /></QueryClientProvider>)
  fireEvent.click(await screen.findByRole('button', { name: 'Add plugin' }))
  return installAvailable ? screen.findByRole('button', { name: 'Install disabled' }) : screen.findByRole('dialog', { name: 'Add plugin' })
}

it('previews once, confirms the exact token and reconciles the installed identity', async () => {
  const held = deferred<Awaited<ReturnType<typeof api.installPlugin>>>()
  vi.mocked(api.installPlugin).mockReturnValueOnce(held.promise).mockResolvedValueOnce({ name: 'probe', key: 'actual-name', status: 'installed', enabled: false })
  const install = await setup()
  fireEvent.click(install)
  fireEvent.click(install)
  await waitFor(() => expect(api.installPlugin).toHaveBeenCalledTimes(1))
  held.resolve({ name: 'probe', status: 'needs_consent', findings: 'No dependencies or host capabilities are granted', consent_token: 'bound-preview' })
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog).toHaveTextContent('No dependencies or host capabilities are granted')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Install disabled' }))
  await waitFor(() => expect(api.installPlugin).toHaveBeenCalledWith('probe', 'bound-preview'))
  await waitFor(() => expect(api.fetchPluginCatalog).toHaveBeenCalledTimes(2))
})

it('ignores a preview returned after profile replacement', async () => {
  const held = deferred<Awaited<ReturnType<typeof api.installPlugin>>>()
  vi.mocked(api.installPlugin).mockReturnValue(held.promise)
  fireEvent.click(await setup())
  await waitFor(() => expect(api.installPlugin).toHaveBeenCalledTimes(1))
  state.context = {}
  held.resolve({ name: 'probe', status: 'needs_consent', findings: 'Old profile', consent_token: 'old-profile-token' })
  await waitFor(() => expect(api.installPlugin).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
})

it('queries as the user types and shows the first page again when cleared', async () => {
  vi.mocked(api.fetchPluginCatalog).mockImplementation((query) => Promise.resolve(query === 'syn'
    ? { supported: true, read_only: false, entries: [{ ...entry, name: 'synth', title: 'Synth' }], total: 1, next_offset: null }
    : { supported: true, read_only: false, entries: [entry], total: 1, next_offset: null }))
  await setup()
  const search = screen.getByRole('searchbox', { name: 'Search plugins' })
  fireEvent.change(search, { target: { value: 'syn' } })
  expect(await screen.findByText('Synth')).toBeVisible()
  expect(api.fetchPluginCatalog).toHaveBeenLastCalledWith('syn', 0)
  fireEvent.change(search, { target: { value: '' } })
  expect(await screen.findByText('Probe')).toBeVisible()
  expect(screen.queryByText('Synth')).not.toBeInTheDocument()
})

it('ends each row in one action or the word Installed, and opens details from the row', async () => {
  vi.mocked(api.fetchPluginCatalog).mockResolvedValue({ supported: true, read_only: false, total: 2, next_offset: null, entries: [entry, { ...entry, name: 'held', title: 'Held', installed_key: 'held', installed_sha: 'b'.repeat(40), can_install: false }] })
  await setup()
  const dialog = screen.getByRole('dialog', { name: 'Add plugin' })
  expect(within(dialog).queryByRole('button', { name: 'Details' })).not.toBeInTheDocument()
  const held = within(dialog).getByRole('button', { name: /Held/ })
  expect(held).toHaveAttribute('aria-expanded', 'false')
  expect(within(dialog).getAllByRole('button', { name: 'Install disabled' })).toHaveLength(1)
  expect(within(dialog).getByText('Installed')).toBeVisible()
  expect(within(dialog).queryByText('verified · tools')).not.toBeInTheDocument()
  fireEvent.click(held)
  expect(held).toHaveAttribute('aria-expanded', 'true')
  expect(within(dialog).getByText('verified · tools')).toBeVisible()
  expect(within(dialog).getByText('b'.repeat(40))).toBeVisible()
})

it('returns to the first page when a search is cleared after paging', async () => {
  vi.mocked(api.fetchPluginCatalog).mockImplementation((query, offset) => Promise.resolve(query === 'syn'
    ? { supported: true, read_only: false, entries: [{ ...entry, name: 'synth', title: 'Synth' }], total: 1, next_offset: null }
    : offset === 0
      ? { supported: true, read_only: false, entries: [entry], total: 2, next_offset: 1 }
      : { supported: true, read_only: false, entries: [{ ...entry, name: 'later', title: 'Later' }], total: 2, next_offset: null }))
  await setup()
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  expect(await screen.findByText('Later')).toBeVisible()
  const search = screen.getByRole('searchbox', { name: 'Search plugins' })
  fireEvent.change(search, { target: { value: 'syn' } })
  expect(await screen.findByText('Synth')).toBeVisible()
  fireEvent.change(search, { target: { value: '' } })
  expect(await screen.findByText('Probe')).toBeVisible()
  expect(screen.queryByText('Later')).not.toBeInTheDocument()
})

it('shows Agent capability descriptions and sends grant_capabilities only when approved', async () => {
  const capabilities = {
    declared: ['tools.override'],
    supported: ['tools.override'],
    unsupported: [],
    hash: '1'.repeat(64),
    descriptions: { 'tools.override': 'Replace built-in tools (e.g. shell_exec, write_file)' },
    can_grant: true,
  }
  vi.mocked(api.installPlugin)
    .mockResolvedValueOnce({ name: 'probe', status: 'needs_consent', findings: 'Probe · verified', consent_token: 'cap-token-1', capabilities })
    .mockResolvedValueOnce({ name: 'probe', key: 'probe', status: 'installed', enabled: false })
    .mockResolvedValueOnce({ name: 'probe', status: 'needs_consent', findings: 'Probe · verified', consent_token: 'cap-token-2', capabilities })
    .mockResolvedValueOnce({ name: 'probe', key: 'probe', status: 'installed', enabled: false, granted_capabilities: ['tools.override'] })

  const install = await setup()
  fireEvent.click(install)
  const firstDialog = await screen.findByRole('alertdialog')
  expect(firstDialog).toHaveTextContent('tools.override')
  expect(firstDialog).toHaveTextContent('Replace built-in tools (e.g. shell_exec, write_file)')
  const toggle = within(firstDialog).getByRole('switch', { name: 'Grant these host capabilities on install' })
  expect(toggle).not.toBeChecked()

  // Confirm without enabling -> zero-grant disabled install.
  fireEvent.click(within(firstDialog).getByRole('button', { name: 'Install disabled' }))
  await waitFor(() => expect(api.installPlugin).toHaveBeenLastCalledWith('probe', 'cap-token-1'))

  // Open a second preview, enable the opt-in switch, and confirm -> grant_capabilities: true.
  fireEvent.click(install)
  const secondDialog = await screen.findByRole('alertdialog')
  const secondToggle = within(secondDialog).getByRole('switch', { name: 'Grant these host capabilities on install' })
  expect(secondToggle).not.toBeChecked()
  fireEvent.click(secondToggle)
  expect(secondToggle).toBeChecked()
  fireEvent.click(within(secondDialog).getByRole('button', { name: 'Install disabled' }))
  await waitFor(() => expect(api.installPlugin).toHaveBeenLastCalledWith('probe', 'cap-token-2', true))
})

it('hides capability grant opt-in when the server sets can_grant to false', async () => {
  vi.mocked(api.installPlugin)
    .mockResolvedValueOnce({
      name: 'probe',
      status: 'needs_consent',
      findings: 'Probe · verified',
      consent_token: 'unsup-token',
      capabilities: {
        declared: ['tools.override', 'future.unknown'],
        supported: ['tools.override'],
        unsupported: ['future.unknown'],
        hash: '2'.repeat(64),
        descriptions: { 'tools.override': 'Replace built-in tools' },
        can_grant: false,
      },
    })
    .mockResolvedValueOnce({ name: 'probe', key: 'probe', status: 'installed', enabled: false })
    .mockResolvedValueOnce({
      name: 'probe',
      status: 'needs_consent',
      findings: 'Probe · verified',
      consent_token: 'server-denied-token',
      capabilities: {
        declared: ['tools.override'],
        supported: ['tools.override'],
        unsupported: [],
        hash: '3'.repeat(64),
        descriptions: { 'tools.override': 'Replace built-in tools' },
        can_grant: false,
      },
    })
    .mockResolvedValueOnce({ name: 'probe', key: 'probe', status: 'installed', enabled: false })

  const install = await setup()
  fireEvent.click(install)
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog).toHaveTextContent('Unsupported capabilities: future.unknown')
  expect(within(dialog).queryByRole('switch')).not.toBeInTheDocument()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Install disabled' }))
  await waitFor(() => expect(api.installPlugin).toHaveBeenLastCalledWith('probe', 'unsup-token'))

  // Even with only supported capabilities, the client follows server-owned can_grant: false.
  fireEvent.click(install)
  const secondDialog = await screen.findByRole('alertdialog')
  expect(secondDialog).toHaveTextContent('tools.override')
  expect(within(secondDialog).queryByRole('switch')).not.toBeInTheDocument()
  fireEvent.click(within(secondDialog).getByRole('button', { name: 'Install disabled' }))
  await waitFor(() => expect(api.installPlugin).toHaveBeenLastCalledWith('probe', 'server-denied-token'))
})
