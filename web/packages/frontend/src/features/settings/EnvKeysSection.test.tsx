import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import type { EnvKeyItem, EnvKeysList } from '@maudecode/talaria-web-contracts'

vi.mock(import('../../api/endpoints'), async (importOriginal) => {
  const { pendingEndpoints } = await import('../../test/responses')
  return pendingEndpoints(await importOriginal())
})
vi.mock('../toast/toast', () => ({ showToast: vi.fn() }))

import { deleteEnvKey, fetchEnvKeys, setEnvKey } from '../../api/endpoints'
import { BootstrapContext } from '../../app/bootstrap'
import { DEFAULT_BOOTSTRAP } from '../../schemas/adapters/memory'
import { ApiError } from '../../schemas/common'
import { deferred, testQueryClient } from '../../test/fixtures'
import { contractOutput } from '../../test/responses'
import { renderRouted } from '../../test/router'
import { showToast } from '../toast/toast'
import { SectionMenu } from './SettingsLayout'
import { SettingsSection } from './SettingsSection'

function makeItem(overrides: Partial<EnvKeyItem> & Pick<EnvKeyItem, 'key' | 'label' | 'section'>): EnvKeyItem {
  return {
    description: '',
    url: null,
    is_secret: true,
    advanced: false,
    custom: false,
    provider: null,
    provider_label: null,
    tools: [],
    is_set: false,
    source: 'none',
    masked_value: null,
    can_edit: true,
    can_remove: false,
    edit_refusal: null,
    remove_refusal: null,
    ...overrides,
  }
}

function makeEnvKeysList(overrides: Partial<EnvKeysList> = {}): EnvKeysList {
  return contractOutput('envKeys.list', {
    profile: 'default',
    can_manage: true,
    can_add_custom: true,
    managed_install: false,
    refusal: null,
    sections: [
      {
        id: 'provider',
        label: 'Providers',
        keys: [
          makeItem({
            key: 'OPENROUTER_API_KEY',
            label: 'OpenRouter API Key',
            description: 'OpenRouter API key',
            section: 'provider',
            url: 'https://openrouter.ai/keys',
            provider: 'openrouter',
            provider_label: 'OpenRouter',
            is_set: true,
            source: 'dotenv',
            masked_value: 'sk-s...7654',
            can_edit: true,
            can_remove: true,
          }),
        ],
      },
      {
        id: 'tool',
        label: 'Tools',
        keys: [
          makeItem({
            key: 'EXA_API_KEY',
            label: 'Exa API Key',
            description: 'Exa web search API key',
            section: 'tool',
            tools: ['web_search'],
            is_set: true,
            source: 'process_env',
            masked_value: 'exa-...1234',
            can_edit: true,
            can_remove: false,
            remove_refusal: 'Set in the server environment; remove it there.',
          }),
        ],
      },
      {
        id: 'setting',
        label: 'Settings',
        keys: [
          makeItem({
            key: 'HERMES_PROXY_TOKEN',
            label: 'Hermes Proxy Token',
            description: 'Pins the token hermes proxy clients must send as their API key',
            section: 'setting',
            is_secret: true,
            advanced: true,
            is_set: false,
            source: 'none',
            masked_value: null,
            can_edit: true,
            can_remove: false,
          }),
        ],
      },
      {
        id: 'custom',
        label: 'Custom',
        keys: [
          makeItem({
            key: 'CUSTOM_SYNTHETIC_API_KEY',
            label: 'Custom Synthetic API Key',
            section: 'custom',
            custom: true,
            is_set: true,
            source: 'dotenv',
            masked_value: 'sk-c...4433',
            can_edit: true,
            can_remove: true,
          }),
        ],
      },
    ],
    set_count: 3,
    total_count: 4,
    ...overrides,
  })
}

function bootstrapForProfile(profile: string) {
  return { ...DEFAULT_BOOTSTRAP, profile: { name: profile, is_default: profile === 'default' } }
}

function renderKeysSection(qc: QueryClient = testQueryClient(), profile = 'default') {
  return renderRouted(
    <QueryClientProvider client={qc}>
      <BootstrapContext.Provider value={bootstrapForProfile(profile)}>
        <SettingsSection section="keys" />
      </BootstrapContext.Provider>
    </QueryClientProvider>,
  )
}

function keyRow(key: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-env-key="${key}"]`)
  expect(row, `row for ${key}`).not.toBeNull()
  return row!
}

beforeEach(() => {
  vi.mocked(fetchEnvKeys).mockReset()
  vi.mocked(setEnvKey).mockReset()
  vi.mocked(deleteEnvKey).mockReset()
  vi.mocked(showToast).mockReset()
})

describe('Settings › Environment keys (TAL-3127)', () => {
  it('exposes Environment keys in the Settings Profile group', async () => {
    const qc = testQueryClient()
    const view = await renderRouted(
      <QueryClientProvider client={qc}>
        <BootstrapContext.Provider value={DEFAULT_BOOTSTRAP}>
          <SectionMenu />
        </BootstrapContext.Provider>
      </QueryClientProvider>,
    )
    const profileGroup = view.container.querySelector<HTMLElement>('[data-settings-group="profile"]')
    expect(profileGroup).not.toBeNull()
    expect(within(profileGroup!).getByRole('link', { name: 'Environment keys' })).toBeInTheDocument()
  })

  it('renders server-owned sections, HERMES_PROXY_TOKEN, masked values, HelpTip descriptions, and eligibility without plaintext reveal', async () => {
    vi.mocked(fetchEnvKeys).mockResolvedValue(makeEnvKeysList())
    const view = await renderKeysSection()

    await screen.findByText('Hermes Proxy Token')

    // Sections stay in exact server-returned order.
    const groups = [...view.container.querySelectorAll<HTMLElement>('section[data-group^="env-keys-"]')].map((el) => el.getAttribute('aria-label'))
    expect(groups).toEqual(['Providers', 'Tools', 'Settings', 'Custom'])

    // HERMES_PROXY_TOKEN shows under Settings with HelpTip description and password input (no reveal control).
    const proxyRow = keyRow('HERMES_PROXY_TOKEN')
    expect(proxyRow).toHaveAttribute('data-env-set', 'false')
    expect(within(proxyRow).getByText('HERMES_PROXY_TOKEN')).toBeVisible()
    expect(within(proxyRow).getByText('Advanced')).toBeVisible()
    expect(within(proxyRow).getByText('Not set')).toBeVisible()
    expect(within(proxyRow).queryByRole('button', { name: 'Remove key' })).toBeNull()

    await userEvent.click(within(proxyRow).getByRole('button', { name: 'About Hermes Proxy Token' }))
    expect(await screen.findByText('Pins the token hermes proxy clients must send as their API key')).toBeVisible()

    await userEvent.click(within(proxyRow).getByRole('button', { name: 'Set key' }))
    const input = within(proxyRow).getByLabelText('Value for HERMES_PROXY_TOKEN')
    expect(input).toHaveAttribute('type', 'password')
    expect(within(proxyRow).queryByRole('button', { name: /show|reveal/i })).toBeNull()

    // Provider key shows masked value and both actions; process_env key hides Remove and exposes remove_refusal in HelpTip.
    const openrouterRow = keyRow('OPENROUTER_API_KEY')
    expect(within(openrouterRow).getByText('sk-s...7654')).toBeVisible()
    expect(within(openrouterRow).getByRole('button', { name: 'Replace key' })).toBeEnabled()
    expect(within(openrouterRow).getByRole('button', { name: 'Remove key' })).toBeEnabled()

    const exaRow = keyRow('EXA_API_KEY')
    expect(within(exaRow).getByText('exa-...1234')).toBeVisible()
    expect(within(exaRow).getByRole('button', { name: 'Replace key' })).toBeEnabled()
    expect(within(exaRow).queryByRole('button', { name: 'Remove key' })).toBeNull()
    await userEvent.click(within(exaRow).getByRole('button', { name: 'Why EXA_API_KEY cannot be removed' }))
    expect(await screen.findByText('Set in the server environment; remove it there.')).toBeVisible()
  })

  it('shows profile-wide refusal and disables mutations on managed or non-owner listings', async () => {
    vi.mocked(fetchEnvKeys).mockResolvedValue(contractOutput('envKeys.list', {
      profile: 'default',
      can_manage: false,
      can_add_custom: false,
      managed_install: true,
      refusal: 'Managed by NixOS; update declarative config instead.',
      sections: [
        {
          id: 'provider',
          label: 'Providers',
          keys: [
            makeItem({
              key: 'OPENROUTER_API_KEY',
              label: 'OpenRouter API Key',
              section: 'provider',
              is_set: true,
              source: 'managed',
              masked_value: '***',
              can_edit: false,
              can_remove: false,
              edit_refusal: 'Managed by NixOS; update declarative config instead.',
              remove_refusal: 'Managed by NixOS; update declarative config instead.',
            }),
          ],
        },
      ],
      set_count: 1,
      total_count: 1,
    }))
    await renderKeysSection()

    expect(await screen.findByText('Managed by NixOS; update declarative config instead.')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Add custom key' })).toBeNull()
    const row = keyRow('OPENROUTER_API_KEY')
    expect(within(row).getByText('***')).toBeVisible()
    expect(within(row).queryByRole('button', { name: 'Set key' })).toBeNull()
    expect(within(row).queryByRole('button', { name: 'Replace key' })).toBeNull()
    expect(within(row).queryByRole('button', { name: 'Remove key' })).toBeNull()
  })

  it('sets HERMES_PROXY_TOKEN optimistically, clears secret input on cancel and submit, and converges to server mask', async () => {
    const initial = makeEnvKeysList()
    const updatedItem = makeItem({
      key: 'HERMES_PROXY_TOKEN',
      label: 'Hermes Proxy Token',
      description: 'Pins the token hermes proxy clients must send as their API key',
      section: 'setting',
      is_secret: true,
      advanced: true,
      is_set: true,
      source: 'dotenv',
      masked_value: 'prox...1234',
      can_edit: true,
      can_remove: true,
    })
    const afterSet = makeEnvKeysList({
      sections: initial.sections.map((section) => section.id === 'setting' ? { ...section, keys: [updatedItem] } : section),
      set_count: 4,
    })

    vi.mocked(fetchEnvKeys).mockResolvedValueOnce(initial)
    const write = deferred<Awaited<ReturnType<typeof setEnvKey>>>()
    vi.mocked(setEnvKey).mockReturnValueOnce(write.promise)

    await renderKeysSection()
    await screen.findByText('Hermes Proxy Token')

    // Cancel clears secret input state.
    await userEvent.click(within(keyRow('HERMES_PROXY_TOKEN')).getByRole('button', { name: 'Set key' }))
    await userEvent.type(within(keyRow('HERMES_PROXY_TOKEN')).getByLabelText('Value for HERMES_PROXY_TOKEN'), 'discarded-secret')
    await userEvent.click(within(keyRow('HERMES_PROXY_TOKEN')).getByRole('button', { name: 'Cancel' }))
    expect(within(keyRow('HERMES_PROXY_TOKEN')).queryByLabelText('Value for HERMES_PROXY_TOKEN')).toBeNull()

    // Reopening starts empty; submitting applies optimistically and clears plaintext.
    await userEvent.click(within(keyRow('HERMES_PROXY_TOKEN')).getByRole('button', { name: 'Set key' }))
    const input = within(keyRow('HERMES_PROXY_TOKEN')).getByLabelText('Value for HERMES_PROXY_TOKEN')
    expect(input).toHaveValue('')
    await userEvent.type(input, 'proxy-secret-value-1234')
    await userEvent.click(within(keyRow('HERMES_PROXY_TOKEN')).getByRole('button', { name: 'Save' }))

    expect(setEnvKey).toHaveBeenCalledWith({ key: 'HERMES_PROXY_TOKEN', value: 'proxy-secret-value-1234', profile: 'default' })
    expect(within(keyRow('HERMES_PROXY_TOKEN')).queryByLabelText('Value for HERMES_PROXY_TOKEN')).toBeNull()
    expect(keyRow('HERMES_PROXY_TOKEN')).toHaveAttribute('data-env-set', 'true')
    expect(within(keyRow('HERMES_PROXY_TOKEN')).getByText('In .env')).toBeVisible()
    expect(document.body.textContent).not.toContain('proxy-secret-value-1234')

    // Confirm and reconcile to the server-computed masked preview.
    vi.mocked(fetchEnvKeys).mockResolvedValue(afterSet)
    write.resolve(contractOutput('envKeys.set', { ok: true, profile: 'default', key: 'HERMES_PROXY_TOKEN', action: 'added', item: updatedItem }))

    await waitFor(() => expect(within(keyRow('HERMES_PROXY_TOKEN')).getByText('prox...1234')).toBeVisible())
    expect(showToast).toHaveBeenCalledWith('Saved HERMES_PROXY_TOKEN')

    // Reopening Replace starts empty (secret cleared after submit).
    await userEvent.click(within(keyRow('HERMES_PROXY_TOKEN')).getByRole('button', { name: 'Replace key' }))
    expect(within(keyRow('HERMES_PROXY_TOKEN')).getByLabelText('Value for HERMES_PROXY_TOKEN')).toHaveValue('')
  })

  it('rotates an existing key optimistically and rolls back on definite 4xx refusal', async () => {
    vi.mocked(fetchEnvKeys).mockResolvedValue(makeEnvKeysList())
    const write = deferred<Awaited<ReturnType<typeof setEnvKey>>>()
    vi.mocked(setEnvKey).mockReturnValueOnce(write.promise)

    await renderKeysSection()
    await screen.findByText('OpenRouter API Key')

    await userEvent.click(within(keyRow('OPENROUTER_API_KEY')).getByRole('button', { name: 'Replace key' }))
    await userEvent.type(within(keyRow('OPENROUTER_API_KEY')).getByLabelText('Value for OPENROUTER_API_KEY'), 'sk-s...7654')
    await userEvent.click(within(keyRow('OPENROUTER_API_KEY')).getByRole('button', { name: 'Save' }))

    expect(within(keyRow('OPENROUTER_API_KEY')).queryByText('sk-s...7654')).toBeNull()
    expect(within(keyRow('OPENROUTER_API_KEY')).getByText('In .env')).toBeVisible()

    write.reject(new ApiError({ kind: 'http', status: 400, path: '/api/env-keys', message: 'Refusing to save OPENROUTER_API_KEY: display mask sentinel.' }))

    await waitFor(() => expect(within(keyRow('OPENROUTER_API_KEY')).getByText('sk-s...7654')).toBeVisible())
    expect(showToast).toHaveBeenCalledWith('Refusing to save OPENROUTER_API_KEY: display mask sentinel.', 4000, 'error')
  })

  it('adds a custom key optimistically, clears dialog inputs on cancel, and rolls back on refusal', async () => {
    vi.mocked(fetchEnvKeys).mockResolvedValue(makeEnvKeysList())
    const write = deferred<Awaited<ReturnType<typeof setEnvKey>>>()
    vi.mocked(setEnvKey).mockReturnValueOnce(write.promise)

    await renderKeysSection()
    await screen.findByText('OpenRouter API Key')

    // Open, type, cancel -> fields clear on reopen.
    await userEvent.click(screen.getByRole('button', { name: 'Add custom key' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add custom key' })
    await userEvent.type(within(dialog).getByLabelText('Variable name'), 'TEMP_KEY')
    await userEvent.type(within(dialog).getByLabelText('Value'), 'temp-secret')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add custom key' })).toBeNull())

    await userEvent.click(screen.getByRole('button', { name: 'Add custom key' }))
    const reopened = await screen.findByRole('dialog', { name: 'Add custom key' })
    expect(within(reopened).getByLabelText('Variable name')).toHaveValue('')
    expect(within(reopened).getByLabelText('Value')).toHaveValue('')

    await userEvent.type(within(reopened).getByLabelText('Variable name'), 'NEW_CUSTOM_SECRET')
    await userEvent.type(within(reopened).getByLabelText('Value'), 'custom-secret-9999')
    await userEvent.click(within(reopened).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add custom key' })).toBeNull())
    expect(setEnvKey).toHaveBeenCalledWith({ key: 'NEW_CUSTOM_SECRET', value: 'custom-secret-9999', profile: 'default' })
    expect(keyRow('NEW_CUSTOM_SECRET')).toHaveAttribute('data-env-set', 'true')
    expect(document.body.textContent).not.toContain('custom-secret-9999')

    write.reject(new ApiError({ kind: 'http', status: 409, path: '/api/env-keys', message: 'Cannot set NEW_CUSTOM_SECRET: denylisted.' }))

    await waitFor(() => expect(document.querySelector('[data-env-key="NEW_CUSTOM_SECRET"]')).toBeNull())
    expect(showToast).toHaveBeenCalledWith('Cannot set NEW_CUSTOM_SECRET: denylisted.', 4000, 'error')
  })

  it('removes keys optimistically, rolls back on refusal, and reconciles with server on uncertain 5xx response', async () => {
    const initial = makeEnvKeysList()
    vi.mocked(fetchEnvKeys).mockResolvedValue(initial)
    const refusedDelete = deferred<Awaited<ReturnType<typeof deleteEnvKey>>>()
    vi.mocked(deleteEnvKey).mockReturnValueOnce(refusedDelete.promise)

    await renderKeysSection()
    await screen.findByText('Custom Synthetic API Key')

    // Definite refusal rolls back optimistic custom-row removal.
    await userEvent.click(within(keyRow('CUSTOM_SYNTHETIC_API_KEY')).getByRole('button', { name: 'Remove key' }))
    const confirmCustom = await screen.findByRole('alertdialog', { name: 'Remove CUSTOM_SYNTHETIC_API_KEY?' })
    await userEvent.click(within(confirmCustom).getByRole('button', { name: 'Remove key' }))

    expect(deleteEnvKey).toHaveBeenCalledWith({ key: 'CUSTOM_SYNTHETIC_API_KEY', profile: 'default' })
    expect(document.querySelector('[data-env-key="CUSTOM_SYNTHETIC_API_KEY"]')).toBeNull()

    refusedDelete.reject(new ApiError({ kind: 'http', status: 409, path: '/api/env-keys/delete', message: 'Managed by administrator.' }))
    await waitFor(() => expect(document.querySelector('[data-env-key="CUSTOM_SYNTHETIC_API_KEY"]')).not.toBeNull())
    expect(showToast).toHaveBeenCalledWith('Managed by administrator.', 4000, 'error')

    // Uncertain 503 response holds optimistic unset until fresh read reconciles (never replays delete).
    const uncertainDelete = deferred<Awaited<ReturnType<typeof deleteEnvKey>>>()
    const reconcileRead = deferred<EnvKeysList>()
    vi.mocked(deleteEnvKey).mockReturnValueOnce(uncertainDelete.promise)

    await userEvent.click(within(keyRow('OPENROUTER_API_KEY')).getByRole('button', { name: 'Remove key' }))
    const confirmProvider = await screen.findByRole('alertdialog', { name: 'Remove OPENROUTER_API_KEY?' })
    await userEvent.click(within(confirmProvider).getByRole('button', { name: 'Remove key' }))

    expect(keyRow('OPENROUTER_API_KEY')).toHaveAttribute('data-env-set', 'false')
    expect(within(keyRow('OPENROUTER_API_KEY')).getByText('Not set')).toBeVisible()

    vi.mocked(fetchEnvKeys).mockReturnValueOnce(reconcileRead.promise)
    uncertainDelete.reject(new ApiError({ kind: 'http', status: 503, path: '/api/env-keys/delete', message: 'Temporary outage' }))

    // Wait for reconciliation read to start; optimistic state stays until server answers, and delete is never replayed.
    await waitFor(() => expect(vi.mocked(fetchEnvKeys).mock.calls.length).toBeGreaterThanOrEqual(2))
    expect(keyRow('OPENROUTER_API_KEY')).toHaveAttribute('data-env-set', 'false')
    expect(deleteEnvKey).toHaveBeenCalledTimes(2)

    // Server reports the key is still set -> UI converges back to server truth.
    reconcileRead.resolve(initial)
    await waitFor(() => expect(within(keyRow('OPENROUTER_API_KEY')).getByText('sk-s...7654')).toBeVisible())
    expect(keyRow('OPENROUTER_API_KEY')).toHaveAttribute('data-env-set', 'true')
  })

  it('offers row actions through ContextMenu matching visible icon buttons', async () => {
    vi.mocked(fetchEnvKeys).mockResolvedValue(makeEnvKeysList())
    await renderKeysSection()
    await screen.findByText('OpenRouter API Key')

    fireEvent.contextMenu(keyRow('OPENROUTER_API_KEY'))
    const menu = await screen.findByRole('menu', { name: 'Actions for OPENROUTER_API_KEY' })
    expect(within(menu).getByRole('menuitem', { name: 'Replace key' })).toBeVisible()
    expect(within(menu).getByRole('menuitem', { name: 'Remove key' })).toBeVisible()

    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Replace key' }))
    expect(within(keyRow('OPENROUTER_API_KEY')).getByLabelText('Value for OPENROUTER_API_KEY')).toBeVisible()
  })

  it('switches cleanly across profiles without leaking previous rows or open secret inputs', async () => {
    const defaultList = makeEnvKeysList({ profile: 'default' })
    const workList = contractOutput('envKeys.list', {
      profile: 'work',
      can_manage: true,
      can_add_custom: true,
      managed_install: false,
      refusal: null,
      sections: [
        {
          id: 'setting',
          label: 'Settings',
          keys: [
            makeItem({
              key: 'HERMES_PROXY_TOKEN',
              label: 'Hermes Proxy Token',
              section: 'setting',
              advanced: true,
              is_set: true,
              source: 'dotenv',
              masked_value: 'wrk-...9999',
              can_edit: true,
              can_remove: true,
            }),
          ],
        },
      ],
      set_count: 1,
      total_count: 1,
    })

    const qc = testQueryClient()
    const workRead = deferred<EnvKeysList>()
    vi.mocked(fetchEnvKeys).mockResolvedValueOnce(defaultList).mockReturnValueOnce(workRead.promise)

    function SwitchableHarness() {
      const [profile, setProfile] = useState('default')
      return (
        <QueryClientProvider client={qc}>
          <BootstrapContext.Provider value={bootstrapForProfile(profile)}>
            <button type="button" onClick={() => setProfile('work')}>Switch to work</button>
            <SettingsSection section="keys" />
          </BootstrapContext.Provider>
        </QueryClientProvider>
      )
    }

    await renderRouted(<SwitchableHarness />)
    await screen.findByText('sk-s...7654')

    // Open an inline secret editor with an unsaved secret on profile "default".
    await userEvent.click(within(keyRow('HERMES_PROXY_TOKEN')).getByRole('button', { name: 'Set key' }))
    await userEvent.type(within(keyRow('HERMES_PROXY_TOKEN')).getByLabelText('Value for HERMES_PROXY_TOKEN'), 'unsaved-default-secret')

    // Switch active profile to "work": old profile rows and unsaved secret input disappear immediately.
    await userEvent.click(screen.getByRole('button', { name: 'Switch to work' }))
    await waitFor(() => expect(screen.queryByText('sk-s...7654')).toBeNull())
    expect(screen.queryByLabelText('Value for HERMES_PROXY_TOKEN')).toBeNull()

    workRead.resolve(workList)
    await screen.findByText('wrk-...9999')
    expect(document.querySelector('[data-env-profile="work"]')).not.toBeNull()
    expect(document.querySelector('[data-env-key="OPENROUTER_API_KEY"]')).toBeNull()
  })
})
