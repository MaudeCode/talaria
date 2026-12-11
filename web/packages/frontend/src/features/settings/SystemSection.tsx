import { useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Bot, ChevronDown, ChevronUp, CircleArrowUp, Download, History, MessagesSquare, Pause, Power, RefreshCw, Repeat, RotateCw, Sparkles } from 'lucide-react'
import type { AgentUpdateChannel, Settings, WebUpdateChannel } from '@maudecode/talaria-web-contracts'
import { m } from '../../paraglide/messages.js'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { useBootstrap } from '../../app/bootstrap'
import { Button, IconButton } from '../../ui/Button'
import { cn } from '../../ui/cn'
import { Select } from '../../ui/Select'
import { ConfirmDialog, Dialog, DialogFooter } from '../../ui/Dialog'
import { ErrorState, LoadingState } from '../../ui/States'
import { Figure, SectionHeader } from '../../ui/List'
import { StatusDot, type DotState } from '../../ui/Badge'
import { RowIcon, type RowIconSource } from '../../ui/Field'
import { HubHeadActions } from '../../shell/hubHeadSlots'
import { useLocale } from '../../i18n/useLocale'
import { formatPercent, resetTime } from '../../i18n/units'
import { LEVEL_TONE, QuotaMeter } from '../insights/QuotaMeter'

import { showErrorToast } from '../toast/errorToast'
import { useSettingField } from './useSettingField'
import { SettingAction, SettingNumber, SettingRow, SettingToggle, SettingsGroup, SettingsStats, SETTINGS_PAGE } from './SettingsRows'
import type { z } from 'zod'
import type { UpdateApplySchema, UpdateTargetSchema, UpdateVersionSchema } from '@maudecode/talaria-web-contracts'
import { useUpdateProgress } from '../notifications/UpdateNotificationCenter'
import { GatewayRestart } from './GatewayRestart'
import { AgentRestoreRow } from './AgentRestore'
import { AgentBackupRow } from './AgentBackup'
import { markServerStopped } from '../notices/useRuntimeNotices'

const CHANNEL_LABELS: Record<WebUpdateChannel, () => string> = { stable: m.settings_update_channel_stable, nightly: m.settings_update_channel_nightly, experimental: m.settings_update_channel_experimental }
const AGENT_CHANNEL_LABELS: Record<AgentUpdateChannel, () => string> = { stable: m.settings_update_channel_stable, canary: m.settings_update_channel_canary, main: m.settings_update_channel_main }

/**
 * TAL-1828, TAL-2160: Group discussion limits, written to the root profile's config for every profile. The server sends them
 * only to a session that can manage it, and names when a running gateway still holds older limits.
 */
export function GroupDiscussionsGroup() {
  const { settings } = useSettingField(['group_discussion_max_rounds', 'group_discussion_restart_required'])
  if (typeof settings.data?.group_discussion_max_rounds !== 'number') return null
  return (
    <SettingsGroup id="group-discussions" title={m.settings_group_group_discussions()}>
      <SettingNumber icon={Repeat} label={m.settings_label_group_discussion_max_rounds()} settingKey="group_discussion_max_rounds" />
      <SettingNumber icon={MessagesSquare} label={m.settings_label_group_discussion_max_messages()} settingKey="group_discussion_max_messages" />
      {settings.data.group_discussion_restart_required === true ? <SettingAction label={m.settings_label_group_discussion_restart()} icon={RotateCw}><GatewayRestart /></SettingAction> : null}
    </SettingsGroup>
  )
}

export function SystemSection() {
  const bootstrap = useBootstrap()
  const locale = useLocale()
  const qc = useQueryClient()
  const { settings, save, str, bool } = useSettingField(['update_channel', 'update_channels', 'agent_update_channel', 'agent_update_channels', 'agent_channel_selectable', 'ignore_agent_updates', 'webui_version', 'check_for_updates', 'auto_apply_updates', 'agent_version', 'summarize_updates_automatically'])
  const health = useQuery({ queryKey: keys.health.system, queryFn: api.fetchSystemHealth, staleTime: 30_000 })
  const agent = useQuery({ queryKey: keys.health.agent, queryFn: api.fetchAgentHealth, staleTime: 15_000 })
  const updates = useQuery({ queryKey: keys.updates.check, queryFn: () => api.fetchUpdatesCheck(), staleTime: 30_000, refetchInterval: 30_000 })
  const [confirmShutdown, setConfirmShutdown] = useState(false)
  const fail = (e: unknown) => showErrorToast(e)
  const shutdown = useMutation({ mutationFn: api.shutdownServer, onSuccess: () => markServerStopped(qc), onError: fail })
  // The chosen channel is held locally until its save settles; the cache only catches up on success,
  // and a later save (e.g. ignore-agent) must not make the Select snap back meanwhile.
  const [channelDraft, setChannelDraft] = useState<string>()
  const channel = channelDraft ?? str('update_channel', 'stable')
  const webChannels = (settings.data as { update_channels?: WebUpdateChannel[] } | undefined)?.update_channels ?? []
  const setChannel = (v: string) => { setChannelDraft(v); save.mutate({ update_channel: v }, { onError: fail, onSettled: () => { setChannelDraft(undefined); void qc.invalidateQueries({ queryKey: keys.updates.check }) } }) }
  const [agentChannelDraft, setAgentChannelDraft] = useState<string>()
  const agentChannel = agentChannelDraft ?? str('agent_update_channel', 'stable')
  const agentChannels = (settings.data as { agent_update_channels?: AgentUpdateChannel[] } | undefined)?.agent_update_channels ?? []
  const agentChannelSelectable = (settings.data as { agent_channel_selectable?: boolean } | undefined)?.agent_channel_selectable !== false
  const setAgentChannel = (v: string) => { setAgentChannelDraft(v); save.mutate({ agent_update_channel: v }, { onError: fail, onSettled: () => { setAgentChannelDraft(undefined); void qc.invalidateQueries({ queryKey: keys.updates.check }) } }) }
  const [agentConfirmation, setAgentConfirmation] = useState<{ result: z.infer<typeof UpdateApplySchema>; request: ApplyRequest } | null>(null)
  const acceptedAgentConfirmation = useRef(false)
  // TAL-1629: the server's one-shot Update anyway for a Web update blocked only by this server's running chats.
  const [webInterrupt, setWebInterrupt] = useState<{ token: string; runs: number; request: ApplyRequest } | null>(null)
  // TAL-2835: a Web version that drops the installed Agent installs only once its own version is confirmed.
  const [webConfirmation, setWebConfirmation] = useState<{ result: z.infer<typeof UpdateApplySchema>; request: ApplyRequest } | null>(null)
  const acceptedWebConfirmation = useRef(false)
  /** A consent dialog closed without accepting withdraws the notice the server posted while it waits. */
  const closeConsent = (accepted: { current: boolean }, result: z.infer<typeof UpdateApplySchema>) => {
    if (accepted.current) { accepted.current = false; return }
    if (result.notification_id) void api.cancelUpdateNotification(result.notification_id).catch(fail).finally(() => { void qc.invalidateQueries({ queryKey: keys.updateNotifications }) })
  }
  // The server reads persisted settings (channel, ignore-agent) for the forced check, so let every
  // in-flight settings save settle first; the cache then holds whatever actually persisted.
  const settledChannel = () => { const v = qc.getQueryData<Record<string, unknown>>(keys.settings)?.update_channel; return typeof v === 'string' ? v : undefined }
  const settledAgentChannel = (): AgentUpdateChannel | undefined => qc.getQueryData<Settings>(keys.settings)?.agent_update_channel
  const waitForSettings = async () => { while (qc.isMutating({ mutationKey: keys.settings })) await new Promise((r) => setTimeout(r, 50)) }
  const checkNow = useMutation({
    mutationFn: async () => {
      await waitForSettings()
      return api.checkUpdatesNow(settledChannel(), settledAgentChannel())
    },
    onSuccess: (d) => qc.setQueryData(keys.updates.check, d),
    onError: fail,
  })
  // The Updating dialog reports each apply; one mutation per target keeps the other target's action available.
  const progress = useUpdateProgress()
  // `version` names a listed Stable release (TAL-946); without it the server installs the newest.
  const applyTarget = (target: 'webui' | 'agent') => ({
    mutationFn: async (request: ApplyRequest) => {
      await waitForSettings()
      const version = request.version ? { version: request.version } : {}
      const chosenAgentChannel = request.agentChannel ?? settledAgentChannel()
      return target === 'webui' ? api.applyUpdates('apply', settledChannel() ?? channel, 'webui', { ...version, ...(request.interruptToken ? { interrupt_token: request.interruptToken } : {}), ...(request.confirmedWebVersion ? { confirmed_web_version: request.confirmedWebVersion } : {}) })
        : api.applyUpdates('apply', undefined, 'agent', { ...(chosenAgentChannel ? { agent_channel: chosenAgentChannel } : {}), ...(request.confirmedRevision ? { confirmed_agent_revision: request.confirmedRevision } : {}), ...(request.refreshToken ? { agent_refresh_token: request.refreshToken } : {}), ...version })
    },
    onMutate: () => { progress?.begin(target) },
    onSuccess: (r: z.infer<typeof UpdateApplySchema>, request: ApplyRequest) => {
      if (r.confirmation_required && r.candidate_revision && r.agent_channel) {
        progress?.dismiss()
        acceptedAgentConfirmation.current = false
        setAgentConfirmation({ result: r, request: { ...request, agentChannel: r.agent_channel } })
      } else if (target === 'webui' && r.confirmation_required && r.agent_support_confirmation) {
        progress?.dismiss()
        acceptedWebConfirmation.current = false
        setWebConfirmation({ result: r, request })
      } else if (target === 'webui' && r.interrupt_confirmation) {
        progress?.dismiss()
        setWebInterrupt({ token: r.interrupt_confirmation.token, runs: r.interrupt_confirmation.runs, request })
      } else progress?.settle(target, r)
      void qc.invalidateQueries({ queryKey: keys.updates.check })
      void qc.invalidateQueries({ queryKey: keys.updateNotifications })
    },
    onError: (error: unknown) => { progress?.settle(target, { failure: error }); void qc.invalidateQueries({ queryKey: keys.updateNotifications }) },
  })
  const applyWeb = useMutation(applyTarget('webui'))
  const applyAgent = useMutation(applyTarget('agent'))
  /** One version's Install button; the one being applied is busy. */
  const install = (apply: typeof applyWeb) => (v: UpdateVersion) => (
    <IconButton variant="default" label={m.system_install_version({ version: v.version })} onClick={() => apply.mutate({ version: v.ref })} disabled={apply.isPending} aria-busy={(apply.isPending && apply.variables.version === v.ref) || undefined}><Download aria-hidden="true" /></IconButton>
  )
  if (settings.isPending) return <LoadingState />
  if (settings.isError) return <ErrorState error={settings.error} onRetry={() => { void settings.refetch() }} />
  const canManage = bootstrap.auth.can_manage_server
  const webUpdate = updates.data?.webui
  const agentUpdate = updates.data?.agent
  const canApply = (t: Target | null | undefined) => t?.availability === undefined ? t?.can_apply === true : t.availability === 'available'
  const canApplyWeb = canApply(webUpdate)
  const canApplyAgent = canApply(agentUpdate)
  // One failed poll is a transport blip, not a failed check: keep rendering the last server payload
  // while it still answers the selected channels.
  const cachedCurrent = updates.data !== undefined && (updates.data.channel ?? channel) === channel && (updates.data.agent_channel ?? agentChannel) === agentChannel
  const webStatus = pathStatus(webUpdate, WEB, { failed: updates.isError && !cachedCurrent, pending: updates.isPending })
  const agentStatus = pathStatus(agentUpdate, AGENT, { failed: updates.isError && !cachedCurrent, pending: updates.isPending })
  const recheck = () => { void qc.invalidateQueries({ queryKey: keys.updates.check }) }
  const webInstalled = webUpdate?.current_version ?? str('webui_version', bootstrap.webui_version)
  const agentInstalled = agentUpdate?.current_version ?? str('agent_version', '—')
  const disk = health.data?.disk?.percent
  const diskLevel = health.data?.disk?.display_level ?? 'healthy'
  const webHealth = healthText(health.data)
  const agentHealth = healthText(agent.data)
  const checkLabel = checkNow.isPending ? m.settings_checking() : bool('ignore_agent_updates') ? m.system_check_web() : m.system_check_both()
  return (
    <div className={SETTINGS_PAGE} data-section="system">
      <HubHeadActions><IconButton variant="ghost" label={checkLabel} onClick={() => checkNow.mutate()} disabled={checkNow.isPending}><RefreshCw aria-hidden="true" /></IconButton></HubHeadActions>
      <SettingsStats label={m.settings_section_system_title()} stats={[
        { id: 'web', label: WEB, value: webInstalled },
        { id: 'agent', label: AGENT, value: agentInstalled, tone: agentUpdate?.figure_tone ?? undefined },
        ...(disk !== undefined ? [{ id: 'disk', label: m.system_stat_disk_used(), value: formatPercent(locale, disk, 0), tone: LEVEL_TONE[diskLevel] }] : []),
        ...(health.data?.checked_at ? [{ id: 'checked', label: m.system_stat_checked(), value: resetTime(locale, health.data.checked_at) }] : []),
      ]} />
      <SettingsGroup id="software" title={m.system_software()} hint={m.system_updates_intro()}>
        {/* Two paths side by side once the column is 601px wide, stacked in a narrower one (a phone, a split view). */}
        <div className="@container"><div className="grid gap-x-10 gap-y-8 py-3 @min-[601px]:grid-cols-2">
          <UpdatePath id="systemWebPath" title={WEB} icon="talaria" installed={webInstalled} status={webStatus}
            channel={<Select id="settingsUpdateChannel" aria-label={m.settings_label_web_update_channel()} disabled={!canManage} value={channel} onValueChange={setChannel}>
              {webChannels.map((c) => <option key={c} value={c}>{CHANNEL_LABELS[c]()}</option>)}
            </Select>}
            action={canManage && canApplyWeb ? <IconButton variant="default" label={applyWeb.isPending && !applyWeb.variables.version ? m.update_updating() : webUpdate?.state === 'finish' ? m.system_finish_update() : m.system_apply_web_update()} onClick={() => applyWeb.mutate({})} disabled={applyWeb.isPending}><CircleArrowUp aria-hidden="true" /></IconButton> : null}
            older={canManage ? webUpdate?.versions.filter((v) => !v.latest) : undefined} install={install(applyWeb)}
            support={canApplyWeb && webUpdate ? supportOf(webUpdate) : null}
            manualLink={webUpdate?.manual_link === true}
            summary={webUpdate?.summary_available ? <UpdateSummary target="webui" name={WEB} info={webUpdate} /> : null} />
          <UpdatePath id="systemAgentPath" title={AGENT} icon={Bot} installed={agentInstalled} status={agentStatus}
            channel={<Select id="settingsAgentUpdateChannel" aria-label={m.settings_label_agent_update_channel()} disabled={!canManage || !agentChannelSelectable} value={agentChannel} onValueChange={setAgentChannel}>
              {agentChannels.map((c) => <option key={c} value={c}>{AGENT_CHANNEL_LABELS[c]()}</option>)}
            </Select>}
            action={canManage && canApplyAgent ? <IconButton variant="default" label={applyAgent.isPending && !applyAgent.variables.version ? m.update_updating() : m.system_apply_agent_update()} onClick={() => applyAgent.mutate({})} disabled={applyAgent.isPending}><CircleArrowUp aria-hidden="true" /></IconButton> : null}
            older={canManage ? agentUpdate?.versions.filter((v) => !v.latest) : undefined} install={install(applyAgent)}
            support={canApplyAgent && agentUpdate ? supportOf(agentUpdate) : null}
            installedNote={agentUpdate?.current_support_label ?? null}
            summary={agentUpdate?.summary_available ? <UpdateSummary target="agent" name={AGENT} info={agentUpdate} /> : null} />
        </div></div>
      </SettingsGroup>
      <SettingsGroup id="updates" title={m.system_updates()}>
        <SettingToggle label={m.settings_label_check_updates()} hint={m.system_check_updates_hint()} icon={RefreshCw} id="settingsCheckUpdates" settingKey="check_for_updates" fallback disabled={!canManage} />
        <SettingToggle label={m.settings_label_auto_apply_updates()} hint={m.system_auto_apply_hint()} icon={Download} id="settingsAutoApplyUpdates" settingKey="auto_apply_updates" disabled={!canManage || !bool('check_for_updates', true)} />
        {/* TAL-2270: a restart mid-reply continues the chat on the next start. */}
        <SettingToggle label={m.settings_label_continue_interrupted_chats()} hint={m.system_continue_interrupted_hint()} icon={History} id="settingsContinueInterruptedChats" settingKey="continue_interrupted_chats" disabled={!canManage} />
        <SettingToggle label={m.settings_label_ignore_agent_updates()} hint={m.system_agent_manual_hint()} icon={Pause} id="settingsIgnoreAgentUpdates" settingKey="ignore_agent_updates" onSaved={recheck} disabled={!canManage} />
        <SettingToggle label={m.settings_label_summarize_updates_automatically()} icon={Sparkles} id="settingsSummarizeUpdatesAutomatically" settingKey="summarize_updates_automatically" fallback disabled={!canManage || !bool('check_for_updates', true)} />
      </SettingsGroup>
      <GroupDiscussionsGroup />
      <SettingsGroup id="health" title={m.settings_group_health()}>
        <SettingRow label={WEB} icon="talaria"><StatusDot state={webHealth.state}>{webHealth.text}</StatusDot></SettingRow>
        <SettingRow label={AGENT} icon={Bot}><StatusDot state={agentHealth.state}>{agentHealth.text}</StatusDot></SettingRow>
        {disk !== undefined ? (
          <div className="flex flex-col gap-2 py-3" data-disk="">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm font-medium text-text">{m.system_server_disk()}</span>
              <Figure value={formatPercent(locale, disk, 0)} mode={m.provider_quota_metric_used()} tone={LEVEL_TONE[diskLevel]} />
            </div>
            <QuotaMeter level={diskLevel} percent={disk} marker={null} label={`${m.system_server_disk()}: ${formatPercent(locale, disk, 0)} ${m.provider_quota_metric_used()}`} />
          </div>
        ) : null}
      </SettingsGroup>
      {canManage && (
        <SettingsGroup id="server" title={m.settings_group_server()}>
          {agent.data?.gateway_lifecycle ? <SettingAction label={m.system_restart_agent()} icon={RotateCw}><GatewayRestart /></SettingAction> : null}
          <AgentBackupRow />
          <AgentRestoreRow />
          <SettingAction label={m.system_shutdown()} hint={m.system_shutdown_hint()} icon={Power}><IconButton variant="danger" label={m.system_shutdown()} onClick={() => setConfirmShutdown(true)}><Power aria-hidden="true" /></IconButton></SettingAction>
        </SettingsGroup>
      )}
      <ConfirmDialog open={confirmShutdown} onOpenChange={setConfirmShutdown} title={m.system_shutdown()} description={m.system_shutdown_confirm()} confirmLabel={m.system_shutdown()} cancelLabel={m.cancel()} danger onConfirm={() => shutdown.mutate()} />
      {/* Cancel sends nothing; the confirmation is sent once, with the same update. */}
      <ConfirmDialog open={webInterrupt !== null} onOpenChange={(open) => { if (!open) setWebInterrupt(null) }} title={m.system_web_interrupt_title()} description={webInterrupt ? m.system_web_interrupt_warning({ n: webInterrupt.runs }) : ''} confirmLabel={m.system_agent_update_anyway()} cancelLabel={m.cancel()} danger onConfirm={() => { if (webInterrupt) applyWeb.mutate({ ...webInterrupt.request, interruptToken: webInterrupt.token }) }} />
      {/* TAL-2836: the server's own words; Cancel withdraws the waiting notice, and Update anyway resends with this exact version. */}
      <ConfirmDialog open={webConfirmation !== null} onOpenChange={(open) => { if (!open && webConfirmation) { setWebConfirmation(null); closeConsent(acceptedWebConfirmation, webConfirmation.result) } }} title={m.system_web_agent_unsupported_title()} description={webConfirmation?.result.agent_support_confirmation?.message ?? ''} confirmLabel={m.system_agent_update_anyway()} cancelLabel={m.cancel()} danger onConfirm={() => { const offer = webConfirmation?.result.agent_support_confirmation; if (webConfirmation && offer) { const pending = webConfirmation; acceptedWebConfirmation.current = true; setWebConfirmation(null); applyWeb.mutate({ ...pending.request, confirmedWebVersion: offer.version }) } }} />
      <ConfirmDialog open={agentConfirmation !== null} onOpenChange={(open) => { if (!open && agentConfirmation) { setAgentConfirmation(null); closeConsent(acceptedAgentConfirmation, agentConfirmation.result) } }} title={agentConfirmation?.result.refresh_confirmation ? m.system_agent_refresh_title() : m.system_agent_unsupported_title()} description={agentConfirmation ? agentConfirmation.result.refresh_confirmation ? m.system_agent_refresh_warning({ services: agentConfirmation.result.refresh_confirmation.services.join(', '), revision: agentConfirmation.result.candidate_revision?.slice(0, 12) ?? '' }) : `${m.system_agent_unsupported_warning()} ${m.system_agent_unsupported_identity({ version: agentConfirmation.result.supported_version ?? '—', supported: (agentConfirmation.result.supported_revision ?? '—').slice(0, 12), candidate: (agentConfirmation.result.candidate_revision ?? '').slice(0, 12) })}` : ''} confirmLabel={agentConfirmation?.result.refresh_confirmation ? m.system_agent_refresh_confirm() : m.system_agent_update_anyway()} cancelLabel={m.cancel()} danger onConfirm={() => { if (agentConfirmation) { const pending = agentConfirmation; acceptedAgentConfirmation.current = true; setAgentConfirmation(null); applyAgent.mutate({ ...pending.request, ...(pending.result.refresh_confirmation ? { refreshToken: pending.result.refresh_confirmation.token } : pending.result.candidate_revision ? { confirmedRevision: pending.result.candidate_revision } : {}) }) } }} />
    </div>
  )
}

const WEB = 'Talaria Web'
const AGENT = 'Hermes Agent'
type Target = z.infer<typeof UpdateTargetSchema>
type UpdateVersion = z.infer<typeof UpdateVersionSchema>
interface ApplyRequest { refreshToken?: string; version?: string; confirmedRevision?: string; agentChannel?: AgentUpdateChannel; interruptToken?: string; confirmedWebVersion?: string }
type Tone = 'update' | 'ok' | 'warn' | 'quiet'
interface Support { label: string; warn: boolean }

/**
 * A version's or target's one-line support status, as the server words it: an Agent release against this Talaria
 * (TAL-946), or a Web release against the installed Agent (TAL-2835). Either warns when the server says it needs attention.
 */
const supportOf = (v: Pick<UpdateVersion, 'support' | 'support_label' | 'agent_support' | 'agent_support_label'>): Support | null => {
  const label = v.support_label ?? v.agent_support_label
  return label ? { label, warn: v.support === 'unchecked' || v.agent_support === 'unsupported' } : null
}
interface PathStatus { tone: Tone; text: string; target?: string | undefined; detail?: string | undefined; latestReleaseTag?: string | undefined }

/** One component's update state in the words its channel uses: Stable names releases, Experimental counts commits. */
function pathStatus(t: Target | null | undefined, name: string, { failed, pending }: { failed: boolean; pending: boolean }): PathStatus {
  if (pending && !t) return { tone: 'quiet', text: m.system_checking_named({ name }) }
  if (failed) return { tone: 'warn', text: m.system_check_failed_named({ name }), detail: t?.error }
  if (!t) return { tone: 'quiet', text: m.system_status_unknown_named({ name }) }
  return { ...checkedPathStatus(t, name), latestReleaseTag: t.latest_release_tag_distinct ? t.latest_release_tag : undefined }
}

function checkedPathStatus(t: Target, name: string): PathStatus {
  const target = t.target_version ?? undefined
  const detail = typeof t.message === 'string' ? t.message : undefined
  switch (t.availability) {
    case 'off': return { tone: 'quiet', text: m.system_checks_off({ name }) }
    case 'check_failed': return { tone: 'warn', text: m.system_check_failed_named({ name }), detail: t.error }
    case 'on_server': return {
      tone: 'warn', text: t.state === 'local_changes' ? m.system_local_changes_named({ name }) : m.system_manual_named({ name }),
      target, detail,
    }
    case 'available':
      // State supplies the specific wording for an available update.
      if (t.state === 'finish') return { tone: 'update', text: m.system_finish_named({ name }), target, detail }
      if (t.state === 'commits_behind') return { tone: 'update', text: m.system_commits_behind({ name, n: t.behind ?? 0 }) }
      return { tone: 'update', text: m.system_release_ready({ name }), target, detail: t.installed_unverified ? m.system_installed_unverified() : undefined }
    case 'up_to_date': return { tone: 'ok', text: m.system_up_to_date_named({ name }) }
    default: return { tone: 'quiet', text: m.system_status_unknown_named({ name }) }
  }
}

/** A health row's server dot and its words: `ok` and a reasonless `error` are worded here; a row not yet read is an idle dot. */
function healthText(h: { display_state?: DotState | undefined; display_reason?: string | null | undefined } | undefined): { state: DotState; text: string } {
  const state = h?.display_state ?? 'idle'
  if (state === 'ok') return { state, text: m.system_running_normally() }
  return { state, text: h?.display_reason ?? (state === 'error' ? m.system_not_responding() : '—') }
}

/** "Summarize with AI" and its dialog: the server's summary of this target's pending update, requested only once the dialog opens. */
function UpdateSummary({ target, name, info }: { target: 'webui' | 'agent'; name: string; info: Target }) {
  const [open, setOpen] = useState(false)
  const summary = useQuery({ queryKey: [...keys.updates.summary, target, info.current_sha, info.latest_sha, info.target_version, info.behind], queryFn: () => api.fetchUpdatesSummary(target), enabled: open, staleTime: Infinity, retry: false })
  return (
    <>
      <IconButton variant="default" label={m.system_summarize_with_ai()} onClick={() => setOpen(true)}><Sparkles aria-hidden="true" /></IconButton>
      <Dialog open={open} onOpenChange={setOpen} title={m.system_summary_title({ name })} description={summary.data?.current_version && summary.data.target_version ? `${summary.data.current_version} → ${summary.data.target_version}` : undefined} maxWidth={600}>
        <div className="max-h-[60vh] overflow-y-auto text-sm">
          {summary.isPending ? <p role="status" className="text-muted">{m.system_whats_new_loading()}</p>
            : summary.isError ? (
              <div className="flex flex-wrap items-center gap-3"><p role="alert" className="text-muted">{m.system_whats_new_failed()}</p><IconButton variant="default" label={m.retry()} onClick={() => { void summary.refetch() }}><RefreshCw aria-hidden="true" /></IconButton></div>
            ) : (
              <div className="flex flex-col gap-4">
                {summary.data.summary_sections.map((section) => (
                  <section key={section.title}>
                    <SectionHeader>{section.title}</SectionHeader>
                    <ul className="mt-1 list-disc pl-5 text-muted">{section.items.map((item) => <li key={item}>{item}</li>)}</ul>
                  </section>
                ))}
              </div>
            )}
        </div>
        <DialogFooter className="mt-4"><Button onClick={() => setOpen(false)}>{m.close()}</Button></DialogFooter>
      </Dialog>
    </>
  )
}

// A node is a ring (inset, so it keeps its 11px), filled when it marks a version that is or will be installed.
const NODE: Record<Tone | 'installed', string> = {
  installed: 'ring-text bg-text',
  update: 'ring-accent bg-accent',
  ok: 'ring-success bg-success',
  warn: 'ring-warning bg-bg',
  quiet: 'ring-border2 bg-bg',
}

function PathNode({ tone, children }: { tone: Tone | 'installed'; children: ReactNode }) {
  return (
    <li className="relative pb-4 last:pb-0">
      <span aria-hidden="true" className={cn('absolute top-[5px] -left-[22px] size-[11px] rounded-full ring-2 ring-inset', NODE[tone])} />
      {children}
    </li>
  )
}

function SupportLine({ support }: { support: Support | null }) {
  return support ? <p className="mt-0.5 flex min-w-0 text-xs text-muted">{support.warn ? <StatusDot state="warning" title={support.label}>{support.label}</StatusDot> : support.label}</p> : null
}

/**
 * A component's update path: installed version, then where its channel leads. Older installable releases (TAL-946)
 * fold into one node between them; opening it is this device's choice.
 */
function UpdatePath({ id, title, icon, installed, installedNote, status, channel, action, older = [], install, support, manualLink, summary }: {
  id: string; title: string; icon: RowIconSource; installed: string; installedNote?: string | null; status: PathStatus; channel: ReactNode; action: ReactNode
  older?: UpdateVersion[] | undefined; install: (version: UpdateVersion) => ReactNode; support?: Support | null; manualLink?: unknown; summary?: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const folded = older.filter((v) => v.folded)
  const next = status.tone !== 'ok'
  const statusLines = (
    <>
      <p role="status" className={cn(!next && 'mt-1', 'text-xs', status.tone === 'update' ? 'text-accent-text' : status.tone === 'warn' ? 'text-warning' : 'text-muted')}>{status.text}</p>
      {status.latestReleaseTag ? <p className="mt-0.5 wrap-anywhere text-xs text-muted">{m.system_latest_release_tag({ tag: status.latestReleaseTag })}</p> : null}
    </>
  )
  return (
    <section aria-labelledby={`${id}Heading`} data-update-path={id} className="row-span-2 grid min-w-0 grid-rows-subgrid gap-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span id={`${id}Heading`} className="flex min-w-0 items-center gap-2.5 text-sm font-semibold text-text"><RowIcon icon={icon} />{title}</span>
        {channel}
      </div>
      <ol className={cn('ml-[5px] self-start border-l pl-4', next && status.tone === 'update' ? 'border-accent' : 'border-border')}>
        <PathNode tone={next ? 'installed' : 'ok'}>
          <div className="text-xs text-muted">{m.system_path_installed()}</div>
          <div className="font-mono text-sm text-text break-all">{installed}</div>
          {installedNote ? <p className="mt-1 flex min-w-0"><StatusDot state="warning" title={installedNote}>{installedNote}</StatusDot></p> : null}
          {!next ? statusLines : null}
        </PathNode>
        {next && folded.length ? (
          <PathNode tone="quiet">
            <div className="-my-2 flex items-center gap-1 text-xs text-muted">
              <span>{m.system_more_versions({ n: folded.length })}</span>
              <IconButton variant="ghost" label={m.system_more_versions({ n: folded.length })} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}</IconButton>
            </div>

          </PathNode>
        ) : null}
        {/* Oldest first, so the path reads down toward the newest release; the server keeps some versions unfolded (TAL-2835). */}
        {next ? [...older].reverse().filter((v) => open || !v.folded).map((v) => (
          <PathNode key={v.ref} tone="quiet">
            <div className="font-mono text-sm text-text break-all">{v.version}</div>
            <SupportLine support={supportOf(v)} />
            <div className="mt-2">{install(v)}</div>
          </PathNode>
        )) : null}
        {next ? (
          <PathNode tone={status.tone}>
            {status.target ? <div className="font-mono text-sm text-text break-all">{status.target}</div> : null}
            {statusLines}
            {status.detail ? <p className="mt-0.5 text-xs text-muted">{status.detail}</p> : null}
            {manualLink ? <a className="inline-flex min-h-11 items-center text-xs text-accent-text underline" href="https://github.com/MaudeCode/talaria/releases" target="_blank" rel="noreferrer">{m.system_manual_updates()}</a> : null}
            <SupportLine support={support ?? null} />
            {action || summary ? <div className="mt-2 flex flex-wrap items-center gap-2">{action}{summary}</div> : null}
          </PathNode>
        ) : null}
      </ol>
    </section>
  )
}
