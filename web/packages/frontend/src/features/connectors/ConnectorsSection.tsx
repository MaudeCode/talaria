import { useRef, useState } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ConnectorOperationView, ConnectorToolsView, ConnectorView } from '@maudecode/talaria-web-contracts'
import { ChevronDown, ChevronRight, Plug, Plus, Unplug } from 'lucide-react'
import { m } from '../../paraglide/messages.js'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { isApiError } from '../../schemas/common'
import { useDebounced } from '../../lib/useDebounced'
import { StatusDot } from '../../ui/Badge'
import { IconButton } from '../../ui/Button'
import { cn } from '../../ui/cn'
import { ConfirmDialog } from '../../ui/Dialog'
import { TextInput } from '../../ui/Field'
import { Row, RowList } from '../../ui/List'
import { RowContextMenu, type RowAction } from '../../ui/Menu'
import { EmptyState, ErrorState, LoadingState } from '../../ui/States'
import { showToast } from '../toast/toast'
import { useResourceEffects, useResourceMutation, withEffects } from '../sessions/useResourceMutation'
import { ResourceSwitch } from '../sessions/ResourceSwitch'
import { PageConnect } from './ConnectTargets'
import { OAuthSignIn } from '../onboarding/OAuthSignIn'
import { useStreamContext } from '../../stream/connection'

type Rule = { enabled: boolean } | { tool: string; tool_enabled: boolean }
const ruleResource = (connector: string, rule: Rule) => JSON.stringify(['connector-rule', connector, 'tool' in rule ? rule.tool : null])

const PROBLEM: Record<NonNullable<ConnectorView['accounts'][number]['problem']>, () => string> = {
  pending: m.connectors_account_pending, failed: m.connectors_account_failed, expired: m.connectors_account_expired, revoked: m.connectors_account_revoked, inactive: m.connectors_account_inactive,
}
const FACET: Record<ConnectorToolsView['tools'][number]['facet'], () => string> = {
  read: m.connectors_facet_read, write: m.connectors_facet_write, destructive: m.connectors_facet_destructive, unclassified: m.connectors_facet_unclassified,
}

/** The member-rule write every switch on the page makes; a stale revision reloads the page's rules. */
function useRule() {
  const qc = useQueryClient()
  // Every rule shares one policy revision: writes run one at a time, each on the newest revision this tab knows.
  const chain = useRef<Promise<unknown>>(Promise.resolve())
  const confirmed = useRef<{ read: string; next: string } | null>(null)
  return useResourceMutation({
    resource: ({ connector, rule }: { connector: string; revision: string; rule: Rule }) => ruleResource(connector, rule),
    effect: ({ rule }) => ({ value: 'tool' in rule ? rule.tool_enabled : rule.enabled }),
    queryKey: keys.connectors.all,
    readKeys: () => [keys.connectors.page, ['connectors', 'tools']],
    mutationFn: ({ connector, revision, rule }: { connector: string; revision: string; rule: Rule }) => {
      // After a write whose outcome is unknown, only the server knows the current revision: read it before the next one.
      const write = chain.current.then(() => qc.getQueryData<{ policy_revision?: string | null }>(keys.connectors.page)?.policy_revision, async () => {
        confirmed.current = null
        return (await api.fetchConnectors()).policy_revision
      }).then(async (latest) => {
        // Until the page rereads, its revision is the one this tab's last confirmed write already advanced.
        const read = latest ?? revision
        const base = confirmed.current?.read === read ? confirmed.current.next : read
        const result = await api.setConnectorRule(connector, base, rule)
        confirmed.current = { read, next: result.revision }
        return result
      })
      chain.current = write
      return write
    },
    onError: (error) => showToast(isApiError(error) && error.code === 'policy_conflict' ? m.connectors_rule_conflict() : error instanceof Error && error.message ? error.message : m.connectors_failed(), 5000, 'error'),
  })
}

/** TAL-818: Nous tool-gateway apps from the server's page view: connect, disconnect, and the member rules for apps and tools. */
export function ConnectorsSection() {
  const page = useQuery({ queryKey: keys.connectors.page, queryFn: api.fetchConnectors, staleTime: 30_000,
    refetchInterval: (query) => query.state.data?.sign_in_offer?.refresh_after ? query.state.data.sign_in_offer.refresh_after * 1000 : false })
  const context = useStreamContext()
  const [signInContext, setSignInContext] = useState<object | null>(null)
  const signInActive = signInContext === context
  const effects = useResourceEffects()
  const dismiss = useResourceMutation({
    resource: (id: string) => `connector-offer:${id}`, effect: () => ({ remove: true }),
    queryKey: keys.connectors.all, readKeys: () => [keys.connectors.page],
    mutationFn: (id: string) => api.dismissConnectorOffer(id),
    onError: (error) => showToast(error instanceof Error ? error.message : m.connectors_failed(), 5000, 'error'),
  })
  const rule = useRule()
  const { refetch } = page
  const refresh = () => { void refetch() }
  if (page.isPending) return <LoadingState />
  if (page.isError && !page.data) return <ErrorState error={page.error} onRetry={() => { void page.refetch() }} />
  if (!page.data?.available) return <EmptyState>{m.connectors_unavailable()}</EmptyState>
  const revision = page.data.policy_revision
  const offer = page.data.sign_in_offer
  const offered = offer?.visible && !effects[`connector-offer:${offer.offer_id}`]?.remove
  return (
    <>
    {(page.data.sign_in_required || offered || signInActive) && <OAuthSignIn provider="nous" label="Nous Portal" signedIn={false} compact idPrefix="connectorsOauth"
      resultOnly={signInActive && !page.data.sign_in_required && !offered}
      canStart={page.data.sign_in_required || offer?.actions.includes('sign_in')} onStart={() => setSignInContext(context)}
      onDismiss={offered && offer?.actions.includes('dismiss') ? () => { if (offer.offer_id) { setSignInContext(null); dismiss.mutate(offer.offer_id) } } : undefined}
      onApproved={() => { setSignInContext(null); refresh() }} />}
    {!page.data.sign_in_required && page.data.rules_error && <p role="status" className="mb-2 flex min-w-0" data-connectors-rules-error><StatusDot state="error" title={page.data.rules_error}>{page.data.rules_error}</StatusDot></p>}
    {page.data.connectors.length === 0 && !page.data.sign_in_required && <EmptyState compact>{m.connectors_empty()}</EmptyState>}
    <RowList aria-label={m.settings_section_connectors_title()} data-section="connectors">
      {page.data.connectors.map((connector) => (
        <ConnectorRow key={connector.slug} connector={connector} ruleBusy={!revision}
          onRule={(next) => { if (revision) rule.mutate({ connector: connector.slug, revision, rule: next }) }} />
      ))}
    </RowList>
    </>
  )
}

function ConnectorRow({ connector, ruleBusy, onRule }: { connector: ConnectorView; ruleBusy: boolean; onRule: (rule: Rule) => void }) {
  const qc = useQueryClient()
  const effects = useResourceEffects<boolean>()
  const [operation, setOperation] = useState<ConnectorOperationView | null>(null)
  const [toolsOpen, setToolsOpen] = useState(false)
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null)
  const connect = useMutation({
    mutationFn: () => api.connectConnector(connector.slug),
    onSuccess: setOperation,
    onError: (error) => showToast(error.message || m.connectors_failed(), 5000, 'error'),
  })
  const remove = useResourceMutation({
    resource: (id: string) => `connector-account:${id}`, effect: () => ({ remove: true }),
    queryKey: keys.connectors.all, readKeys: () => [keys.connectors.page],
    mutationFn: (id) => api.removeConnectorAccount(id),
    onSuccess: () => showToast(m.connectors_disconnected_toast({ name: connector.name })),
    onError: (error) => showToast(error instanceof Error && error.message ? error.message : m.connectors_failed(), 5000, 'error'),
  })
  const accounts = withEffects(connector.accounts, (account) => `connector-account:${account.connection_id}`, effects)
  const actions: RowAction[] = operation ? [] : [{ label: connector.connected ? m.connectors_add_account() : m.connectors_connect(), run: () => connect.mutate(), disabled: connect.isPending }]
  const ConnectIcon = connector.connected ? Plus : Plug
  // TAL-2131: the org-lock word leads the second line instead of a chip.
  const second = [connector.org_locked ? m.connectors_org_locked() : null, connector.description].filter(Boolean).join(' · ')
  return (
    <Row data-connector={connector.slug}>
      {/* The header line alone carries the menu, so each account row below keeps its own. */}
      <RowContextMenu label={m.connectors_row_menu()} actions={actions} trigger={<div className="flex items-center gap-3">
        {connector.logo_url && <img src={connector.logo_url} alt="" className="size-6 shrink-0 rounded" />}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
            <span className="font-medium text-text">{connector.name}</span>
            {connector.connected && <StatusDot state="ok">{m.connectors_state_connected()}</StatusDot>}
          </div>
          {second && <div className="truncate text-xs text-muted" title={second}>{second}</div>}
        </div>
        {actions.map((action) => <IconButton key={action.label} variant="default" label={action.label} disabled={action.disabled} onClick={action.run}><ConnectIcon aria-hidden="true" /></IconButton>)}
        <ResourceSwitch effect={effects[ruleResource(connector.slug, { enabled: connector.enabled })]} checked={connector.enabled} disabled={!connector.rules_editable || ruleBusy} onCheckedChange={(enabled) => onRule({ enabled })}
          aria-label={m.connectors_enabled_aria({ name: connector.name })} />
      </div>} />
      {operation && <PageConnect initial={operation} name={connector.name} onDone={() => { setOperation(null); void qc.invalidateQueries({ queryKey: keys.connectors.page }) }} />}
      {accounts.length > 0 && (
        <RowList className="pl-9" aria-label={m.connectors_accounts_aria({ name: connector.name })}>
          {accounts.map((account) => {
            const disconnect = { label: m.connectors_disconnect(), run: () => setRemoving({ id: account.connection_id, name: account.name }), danger: true }
            return <RowContextMenu key={account.connection_id} label={m.connectors_account_row_menu()} actions={[disconnect]} trigger={<Row compact>
              <span className="min-w-0 flex-1 truncate text-text">{account.name}</span>
              {account.problem && <span className="text-muted" title={account.status_reason ?? undefined}>{PROBLEM[account.problem]()}</span>}
              <IconButton variant="danger" label={disconnect.label} onClick={disconnect.run}><Unplug aria-hidden="true" /></IconButton>
            </Row>} />
          })}
        </RowList>
      )}
      {connector.connected && (
        <div className="pl-9">
          <div className="flex items-center gap-1 text-xs text-muted">
            <span>{m.connectors_tools()}{connector.tools_off > 0 && ` · ${m.connectors_tools_off({ count: String(connector.tools_off) })}`}</span>
            <IconButton variant="ghost" label={m.connectors_tools()} aria-expanded={toolsOpen} onClick={() => setToolsOpen((open) => !open)}>{toolsOpen ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}</IconButton>
          </div>

          {toolsOpen && <ToolList slug={connector.slug} busy={ruleBusy} onRule={onRule} />}
        </div>
      )}
      <ConfirmDialog open={removing !== null} onOpenChange={(open) => { if (!open) setRemoving(null) }} danger
        title={m.connectors_disconnect_title({ name: removing?.name ?? '' })} description={m.connectors_disconnect_desc({ app: connector.name })}
        confirmLabel={m.connectors_disconnect()} cancelLabel={m.cancel()} onConfirm={() => { if (removing) remove.mutate(removing.id) }} />
    </Row>

  )
}

function ToolList({ slug, busy, onRule }: { slug: string; busy: boolean; onRule: (rule: Rule) => void }) {
  const effects = useResourceEffects<boolean>()
  const [filter, setFilter] = useState('')
  const q = useDebounced(filter.trim(), 250)
  const tools = useQuery({ queryKey: keys.connectors.tools(slug, q), queryFn: () => api.fetchConnectorTools(slug, q), staleTime: 30_000, placeholderData: keepPreviousData })
  if (tools.isPending) return <LoadingState />
  if (tools.isError && !tools.data) return <ErrorState error={tools.error} onRetry={() => { void tools.refetch() }} />
  const shown = tools.data?.tools ?? []
  return (
    <div className="mt-1 flex flex-col gap-1">
      <TextInput type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={m.connectors_tools_filter()} aria-label={m.connectors_tools_filter()} autoComplete="off" />
      {q && shown.length === 0 ? <EmptyState compact>{m.connectors_tools_filter_empty()}</EmptyState> : (
        <RowList aria-label={m.connectors_tools()} className={cn(tools.isPlaceholderData && 'opacity-60')}>
          {shown.map((tool) => (
            <Row compact key={tool.slug}>
              <span className="text-sm text-text">{tool.name}</span>
              <span className="text-xs text-muted">{FACET[tool.facet]()}</span>
              {tool.locked && <span className="text-xs text-muted">{m.connectors_org_locked()}</span>}
              <ResourceSwitch className="ml-auto" effect={effects[ruleResource(slug, { tool: tool.slug, tool_enabled: tool.enabled })]} checked={tool.enabled} disabled={!tool.editable || busy} onCheckedChange={(on) => onRule({ tool: tool.slug, tool_enabled: on })}
                aria-label={m.connectors_tool_aria({ name: tool.name })} />
              {tool.description && <span className="line-clamp-1 basis-full text-xs text-muted">{tool.description}</span>}

            </Row>
          ))}
        </RowList>
      )}
    </div>
  )
}
