import { useId, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { PluginInstallCapabilities, PluginInstallResult } from '@maudecode/talaria-web-contracts'
import { m } from '../../paraglide/messages.js'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { StatusDot } from '../../ui/Badge'
import { ConfirmDialog } from '../../ui/Dialog'
import { Switch } from '../../ui/Field'
import { showToast } from '../toast/toast'
import { getStreamContext, useStreamContext } from '../../stream/connection'

/** The reviewed catalog install: preview, consent, install, read back. Shared by the Plugins catalog and a provider's card. */
export function usePluginInstall() {
  const qc = useQueryClient()
  const [result, setResult] = useState<{ context: object; value: PluginInstallResult } | null>(null)
  const [grantCapabilities, setGrantCapabilities] = useState(false)
  const streamContext = useStreamContext()
  const active = useRef(false)
  // An installed provider plugin joins the provider cards and the picker.
  const refresh = async () => { await Promise.all([keys.plugins, keys.pluginCatalog, keys.providers, keys.models].map((queryKey) => qc.invalidateQueries({ queryKey }))) }
  const install = useMutation({
    mutationFn: async ({ name, token, grant, context }: { name: string; token?: string; grant?: boolean; context: object }) => {
      if (context !== getStreamContext()) throw new Error(m.plugins_catalog_changed())
      return grant ? api.installPlugin(name, token, true) : api.installPlugin(name, token)
    },
    retry: false,
    onSuccess: (value, variables) => {
      if (variables.context !== getStreamContext()) return
      setGrantCapabilities(false)
      setResult({ context: variables.context, value })
      if (value.status === 'installed') {
        showToast(value.granted_capabilities?.length ? m.plugins_catalog_installed_with_capabilities() : m.plugins_catalog_installed())
        void refresh()
      }
    },
    onError: (error, variables) => {
      if (variables.context !== getStreamContext()) return
      showToast(error instanceof Error ? error.message : String(error), 10000, 'error')
      // Read back even after a lost acknowledgement. Never replay the non-idempotent install.
      void refresh()
    },
    onSettled: () => { active.current = false },
  })
  // `mutate` is stable while the mutation result is not, so the request (a memoized row's prop) stays stable too.
  const { mutate } = install
  const request = (name: string, token?: string, grant = false) => {
    if (active.current) return
    active.current = true
    setGrantCapabilities(false)
    setResult(null)
    mutate({ name, ...(token ? { token } : {}), ...(grant ? { grant: true } : {}), context: getStreamContext() })
  }
  const current = result?.context === streamContext ? result.value : null
  const capabilities = current?.status === 'needs_consent' ? (current.capabilities ?? null) : null
  const canGrant = Boolean(capabilities && capabilities.supported.length > 0 && capabilities.unsupported.length === 0)
  const consent = (
    <ConfirmDialog
      open={current?.status === 'needs_consent'}
      onOpenChange={(open) => { if (!open) { setGrantCapabilities(false); setResult(null) } }}
      title={m.plugins_catalog_install()}
      description={current?.status === 'needs_consent' ? current.findings : undefined}
      confirmLabel={m.plugins_catalog_install()}
      cancelLabel={m.cancel()}
      onConfirm={() => { if (current?.status === 'needs_consent') request(current.name, current.consent_token, canGrant && grantCapabilities) }}
    >
      {capabilities && (capabilities.supported.length > 0 || capabilities.unsupported.length > 0) && (
        <PluginCapabilityDisclosure
          capabilities={capabilities}
          canGrant={canGrant}
          grantCapabilities={grantCapabilities}
          onGrantChange={setGrantCapabilities}
        />
      )}
    </ConfirmDialog>
  )
  return {
    request,
    consent,
    isInstalling: (name: string) => install.isPending && install.variables.name === name,
    blocked: (name: string) => (current?.name === name && current.status === 'blocked' ? <BlockedFindings>{current.findings}</BlockedFindings> : null),
  }
}

function PluginCapabilityDisclosure({ capabilities, canGrant, grantCapabilities, onGrantChange }: { capabilities: PluginInstallCapabilities; canGrant: boolean; grantCapabilities: boolean; onGrantChange: (checked: boolean) => void }) {
  const switchId = useId()
  return (
    <div className="mt-3 border-t border-border-subtle pt-3" data-section="plugin-capabilities">
      <div className="text-xs font-semibold text-strong">{m.plugins_catalog_capabilities()}</div>
      {capabilities.supported.length > 0 && (
        <ul className="mt-1.5 flex flex-col divide-y divide-border-subtle">
          {capabilities.supported.map((cap) => (
            <li key={cap} className="py-1.5" data-capability={cap}>
              <div className="font-mono text-xs font-medium text-text [overflow-wrap:anywhere]">{cap}</div>
              {capabilities.descriptions[cap] && (
                <div className="mt-0.5 text-xs text-muted [overflow-wrap:anywhere]">{capabilities.descriptions[cap]}</div>
              )}
            </li>
          ))}
        </ul>
      )}
      {capabilities.unsupported.length > 0 && (
        <div className="mt-2 flex min-w-0">
          <StatusDot state="error" wrap>
            {m.plugins_catalog_capabilities_unsupported({ caps: capabilities.unsupported.join(', ') })}
          </StatusDot>
        </div>
      )}
      {canGrant && (
        <div className="mt-2 flex min-h-11 items-center justify-between gap-3 border-t border-border-subtle pt-2">
          <label htmlFor={switchId} className="cursor-pointer text-sm text-text">
            {m.plugins_catalog_grant_capabilities()}
          </label>
          <Switch id={switchId} checked={grantCapabilities} onCheckedChange={onGrantChange} />
        </div>
      )}
    </div>
  )
}

/** The scan's refusal of an install or update, under the row it refused. */
export function BlockedFindings({ children }: { children: string }) {
  return <p role="alert" className="mt-2 whitespace-pre-line text-xs text-error [overflow-wrap:anywhere]">{children}</p>
}
