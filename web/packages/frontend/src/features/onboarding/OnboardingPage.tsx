import { useEffect, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useForm } from '@tanstack/react-form'
import { z } from 'zod'
import { m } from '../../paraglide/messages.js'
import * as api from '../../api/endpoints'
import { useOnboardingQuery, useSaveSettings } from '../../app/queries'
import type { OnboardingStatus } from '@maudecode/talaria-web-contracts'
import { Button } from '../../ui/Button'
import { TextInput } from '../../ui/Field'
import { Select } from '../../ui/Select'
import { cn } from '../../ui/cn'
import { Badge, Dot, type DotState } from '../../ui/Badge'
import { Row, RowList } from '../../ui/List'
import { showToast } from '../toast/toast'
import { Toaster } from '../toast/Toaster'
import { useLocale } from '../../i18n/useLocale'
import { loadBootstrap } from '../../app/bootstrap'
import { keys } from '../../api/queryKeys'
import { OAuthSignIn } from './OAuthSignIn'

const STEPS = ['system', 'setup', 'workspace', 'password', 'finish'] as const
type Step = (typeof STEPS)[number]

interface FormValues { provider: string; apiKey: string; baseUrl: string; workspace: string; model: string; password: string }
/** Provider entries may carry `requires_base_url` beyond the base schema. */
const ProviderExtra = z.looseObject({ requires_base_url: z.boolean().optional() })

function stepMeta(key: Step): { title: string; desc: string } {
  switch (key) {
    case 'system': return { title: m.onboarding_step_system_title(), desc: m.onboarding_step_system_desc() }
    case 'setup': return { title: m.onboarding_step_setup_title(), desc: m.onboarding_step_setup_desc() }
    case 'workspace': return { title: m.onboarding_step_workspace_title(), desc: m.onboarding_step_workspace_desc() }
    case 'password': return { title: m.onboarding_step_password_title(), desc: m.onboarding_step_password_desc() }
    case 'finish': return { title: m.onboarding_step_finish_title(), desc: m.onboarding_step_finish_desc() }
  }
}

type Notice = { text: string; kind: 'info' | 'success' | 'warn' } | null

function providerStatusLabel(system: NonNullable<OnboardingStatus['system']>): string {
  if (system.chat_ready) return m.onboarding_check_provider_ready()
  if (system.provider_configured) return m.onboarding_check_provider_partial()
  return m.onboarding_check_provider_pending()
}

export function OnboardingPage() {
  useLocale()
  const status = useOnboardingQuery()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const saveSettings = useSaveSettings()
  const [step, setStep] = useState(0)
  const [errorNotice, setErrorNotice] = useState<Notice>(null)
  const [busy, setBusy] = useState(false)
  const data = status.data

  const providers = data?.setup?.providers ?? []
  const workspaces = data?.workspaces?.items ?? []

  const form = useForm({
    defaultValues: { provider: 'openrouter', apiKey: '', baseUrl: '', workspace: '', model: '', password: '' },
    onSubmit: async ({ value }) => {
      await finish(value)
    },
  })

  // The form starts from the first status; a later refetch (after a sign-in) must not undo the user's choices.
  const initialized = useRef(false)
  useEffect(() => {
    if (!data) return
    if (!initialized.current) {
      initialized.current = true
      const current = data.setup?.current ?? {}
      form.setFieldValue('provider', current.provider ?? 'openrouter')
      form.setFieldValue('workspace', data.workspaces?.last ?? data.settings?.default_workspace ?? '')
      form.setFieldValue('model', data.settings?.default_model ?? current.model ?? '')
      form.setFieldValue('baseUrl', current.base_url ?? '')
    }
    if (data.completed) void navigate({ to: '/' })
  }, [data, form, navigate])

  const key = STEPS[step] ?? 'system'
  const system = data?.system ?? {}
  const settings = data?.settings ?? {}

  const stepNotice = ((): Notice => {
    if (!data) return null
    if (key === 'system') {
      const ok = !!system.chat_ready
      const fallback = ok ? m.onboarding_notice_system_ready() : m.onboarding_notice_system_unavailable()
      const note = system.provider_note === undefined || system.provider_note === '' ? fallback : system.provider_note
      return { text: note, kind: ok ? 'success' : system.hermes_found && system.imports_ok ? 'info' : 'warn' }
    }
    if (key === 'setup') return { text: system.chat_ready ? m.onboarding_notice_setup_already_ready() : m.onboarding_notice_setup_choose(), kind: system.chat_ready ? 'success' : 'info' }
    if (key === 'workspace') return { text: m.onboarding_notice_workspace(), kind: 'info' }
    if (key === 'password') return { text: settings.password_enabled ? m.onboarding_notice_password_enabled() : m.onboarding_notice_password_recommended(), kind: settings.password_enabled ? 'success' : 'info' }
    return { text: m.onboarding_notice_finish(), kind: 'success' }
  })()
  const notice = errorNotice ?? stepNotice
  const setNotice = (n: Notice) => setErrorNotice(n)

  const selectedProvider = (id: string) => providers.find((p) => p.id === id) ?? null
  // A sign-in saves the credential server-side: the server's `approved` counts until the refreshed status reports `signed_in`.
  const [approvedSignIns, setApprovedSignIns] = useState<ReadonlySet<string>>(() => new Set())
  const signedIn = (p: { id: string; signed_in?: boolean | undefined } | null) => !!p && (!!p.signed_in || approvedSignIns.has(p.id))
  const onSignedIn = (id: string) => {
    setApprovedSignIns((current) => (current.has(id) ? current : new Set(current).add(id)))
    void qc.invalidateQueries({ queryKey: keys.onboarding })
  }

  async function saveProviderSetup(v: FormValues) {
    const current = data?.setup?.current ?? {}
    const unchanged = current.provider === v.provider && (current.model ?? '') === v.model && (current.base_url ?? '') === v.baseUrl
    const currentIsOauth = !!data?.setup?.current_is_oauth
    if (unchanged && !v.apiKey && (system.chat_ready || currentIsOauth)) return
    const body: Record<string, unknown> = { provider: v.provider, model: v.model }
    if (v.apiKey) body.api_key = v.apiKey
    if (v.baseUrl) body.base_url = v.baseUrl
    await api.onboardingSetup(body)
  }

  async function saveDefaults(v: FormValues) {
    if (!v.workspace) throw new Error(m.onboarding_error_choose_workspace())
    if (!v.model) throw new Error(m.onboarding_error_choose_model())
    if (!workspaces.some((w) => w.path === v.workspace)) await api.addWorkspace(v.workspace)
    const body: Record<string, unknown> = { default_workspace: v.workspace }
    if (v.password) body._set_password = v.password
    await saveSettings.mutateAsync(body)
  }

  async function finish(v: FormValues) {
    await saveProviderSetup(v)
    await saveDefaults(v)
    await api.onboardingComplete()
    showToast(m.onboarding_complete())
    await loadBootstrap()
    await qc.invalidateQueries()
    await navigate({ to: '/', search: { action: 'new-chat' } })
  }

  async function next() {
    setBusy(true)
    // A rejected advance rather than try/finally: React Compiler cannot lower `finally` or a `throw` inside `try`.
    const advance = async () => {
      const v = form.state.values
      if (key === 'setup') {
        if (!v.provider) throw new Error(m.onboarding_error_provider_required())
        const raw = selectedProvider(v.provider)
        if (raw?.oauth_flow && !signedIn(raw)) throw new Error(m.onboarding_error_sign_in_required())
        const extra = raw ? ProviderExtra.safeParse(raw) : null
        const requiresBaseUrl = !!(extra?.success && extra.data.requires_base_url)
        if ((v.provider === 'custom' || requiresBaseUrl) && !v.baseUrl) throw new Error(m.onboarding_error_base_url_required())
        if (requiresBaseUrl) {
          const probe = await api.onboardingProbe({ provider: v.provider, base_url: v.baseUrl, api_key: v.apiKey })
          if (!(probe.ok ?? probe.success)) throw new Error(probe.error ?? probe.message ?? m.onboarding_error_probe_failed())
        }
      }
      if (key === 'workspace') {
        if (!v.workspace) throw new Error(m.onboarding_error_workspace_required())
        if (!v.model) throw new Error(m.onboarding_error_model_required())
      }
      if (step === STEPS.length - 1) {
        await finish(v)
        return
      }
      setErrorNotice(null)
      setStep(step + 1)
    }
    await advance().catch((e: unknown) => { setNotice({ text: e instanceof Error ? e.message : String(e), kind: 'warn' }) })
    setBusy(false)
  }

  async function skip() {
    try {
      await api.onboardingComplete()
      showToast(m.onboarding_skipped())
      await loadBootstrap()
      await navigate({ to: '/' })
    } catch (e) {
      setNotice({ text: e instanceof Error ? e.message : String(e), kind: 'warn' })
    }
  }

  const modelChoices = (() => {
    const pid = form.state.values.provider
    const group = data?.models?.groups.find((g) => g.provider_id === pid || g.provider === pid)
    return group?.models.map((mm) => mm.id) ?? data?.models?.groups.flatMap((g) => g.models.map((mm) => mm.id)) ?? []
  })()

  return (
    <main className="onboarding-overlay flex min-h-full items-start justify-center overflow-y-auto bg-bg p-4 text-text md:items-center" id="onboardingOverlay">
      <div className="grid w-[min(1040px,100%)] gap-6 py-2 md:grid-cols-[260px_1fr] md:gap-10">
        <aside>
          <Badge tone="border-border text-muted">{m.onboarding_badge()}</Badge>
          <h1 className="mt-3 text-xl font-semibold text-strong" id="onboardingTitle">{m.onboarding_title()}</h1>
          <p className="mt-2 text-sm text-muted" id="onboardingLead">{m.onboarding_lead()}</p>
          <RowList className="mt-5" id="onboardingSteps">
            {STEPS.map((s, idx) => {
              const meta = stepMeta(s)
              return (
                <Row compact key={s} className={cn('flex-nowrap gap-x-3', idx === step ? 'text-strong' : 'text-muted')} aria-current={idx === step ? 'step' : undefined}>
                  <span className="w-4 shrink-0 tabular-nums">{idx + 1}</span>
                  <div className="min-w-0"><div className="text-sm font-medium">{meta.title}</div><div className="text-muted">{meta.desc}</div></div>
                </Row>
              )
            })}
          </RowList>
        </aside>
        <section className="flex min-w-0 flex-col">
          {notice && <p className={cn('mb-4 flex items-baseline gap-2 text-sm', NOTICE_TONE[notice.kind])} role={notice.kind === 'warn' ? 'alert' : 'status'} id="onboardingNotice">{notice.kind === 'success' && <Dot state="ok" className="translate-y-[-1px]" />}{notice.text}</p>}
          {status.isPending && <p className="text-sm text-muted">{m.loading()}</p>}
          {status.isError && <p className="text-sm text-error" role="alert">{m.error_generic()}</p>}
          {data && (
            <form onSubmit={(e) => { e.preventDefault(); void next() }} className="flex min-h-[260px] flex-1 flex-col gap-3" id="onboardingBody" autoComplete="off">
              {key === 'system' && (
                <div className="flex flex-col gap-4">
                  <RowList>
                    <Check ok={!!(system.hermes_found && system.imports_ok)} label={m.onboarding_check_agent()} value={system.hermes_found && system.imports_ok ? m.onboarding_check_agent_ready() : m.onboarding_check_agent_missing()} />
                    <Check ok={!!system.chat_ready} muted={!system.provider_configured} label={m.onboarding_check_provider()} value={providerStatusLabel(system)} />
                    <Check ok={!!settings.password_enabled} muted={!settings.password_enabled} label={m.onboarding_check_password()} value={settings.password_enabled ? m.onboarding_check_password_enabled() : m.onboarding_check_password_disabled()} />
                  </RowList>
                  <div className="text-xs leading-relaxed text-muted">
                    <p><strong className="text-text">{m.onboarding_config_file()}</strong> {system.config_path ?? m.onboarding_unknown()}</p>
                    <p><strong className="text-text">{m.onboarding_env_file()}</strong> {system.env_path ?? m.onboarding_unknown()}</p>
                    {system.missing_modules && system.missing_modules.length > 0 && <p><strong className="text-text">{m.onboarding_missing_imports()}</strong> {system.missing_modules.join(', ')}</p>}
                  </div>
                </div>
              )}
              {key === 'setup' && (
                <>
                  <form.Field name="provider">
                    {(field) => (
                      <label className="flex flex-col gap-1 text-sm">
                        <span>{m.onboarding_provider_label()}</span>
                        <Select id="onboardingProviderSelect" value={field.state.value} onValueChange={(v) => { field.handleChange(v); form.setFieldValue('model', selectedProvider(v)?.default_model ?? '') }}>
                          {providers.map((p) => <option key={p.id} value={p.id}>{p.label ?? p.name ?? p.id}</option>)}
                          {providers.length === 0 && <option value={field.state.value}>{field.state.value}</option>}
                        </Select>
                      </label>
                    )}
                  </form.Field>
                  <form.Subscribe selector={(st) => st.values.provider}>{(providerId) => {
                    const signIn = selectedProvider(providerId)
                    // A sign-in provider takes no API key or base URL: the server runs its device-code flow.
                    if (signIn?.oauth_flow) return <OAuthSignIn key={signIn.id} provider={signIn.id} label={signIn.oauth_label || signIn.label || signIn.id} signedIn={signedIn(signIn)} onApproved={onSignedIn} />
                    return (
                      <>
                        <form.Field name="apiKey">
                          {(field) => (
                            <label className="flex flex-col gap-1 text-sm">
                              <span>{m.onboarding_api_key_label()}</span>
                              <TextInput id="onboardingApiKeyInput" type="password" autoComplete="off" value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} placeholder={m.onboarding_api_key_placeholder()} />
                            </label>
                          )}
                        </form.Field>
                        <form.Field name="baseUrl">
                          {(field) => (
                            <label className="flex flex-col gap-1 text-sm">
                              <span>{m.onboarding_base_url_label()}</span>
                              <TextInput id="onboardingBaseUrlInput" value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} placeholder={m.onboarding_base_url_placeholder()} />
                            </label>
                          )}
                        </form.Field>
                      </>
                    )
                  }}</form.Subscribe>
                  <p className="text-xs text-muted">{data.setup?.unsupported_note ?? ''}</p>
                </>
              )}
              {key === 'workspace' && (
                <>
                  <form.Field name="workspace">
                    {(field) => (
                      <>
                        <label className="flex flex-col gap-1 text-sm">
                          <span>{m.onboarding_workspace_label()}</span>
                          <Select id="onboardingWorkspaceSelect" value={workspaces.some((w) => w.path === field.state.value) ? field.state.value : ''} onValueChange={(v) => field.handleChange(v)}>
                            <option value="">—</option>
                            {workspaces.map((w) => <option key={w.path} value={w.path}>{w.name} — {w.path}</option>)}
                          </Select>
                        </label>
                        <label className="flex flex-col gap-1 text-sm">
                          <span>{m.onboarding_workspace_or_path()}</span>
                          <TextInput id="onboardingWorkspaceInput" value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} placeholder={m.onboarding_workspace_placeholder()} />
                        </label>
                      </>
                    )}
                  </form.Field>
                  <form.Field name="model">
                    {(field) => (
                      <label className="flex flex-col gap-1 text-sm">
                        <span>{m.onboarding_model_label()}</span>
                        <TextInput id="onboardingModelInput" list="onboardingModelChoices" value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} />
                        <datalist id="onboardingModelChoices">{modelChoices.map((id) => <option key={id} value={id} />)}</datalist>
                      </label>
                    )}
                  </form.Field>
                </>
              )}
              {key === 'password' && (
                <form.Field name="password">
                  {(field) => (
                    <>
                      <label className="flex flex-col gap-1 text-sm">
                        <span>{m.onboarding_password_label()}</span>
                        <TextInput id="onboardingPasswordInput" type="password" autoComplete="new-password" value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} placeholder={m.onboarding_password_placeholder()} />
                      </label>
                      <p className="text-xs text-muted">{m.onboarding_password_help()}</p>
                    </>
                  )}
                </form.Field>
              )}
              {key === 'finish' && (
                <div className="flex flex-col gap-4">
                  <RowList>
                    <SummaryRow label={m.onboarding_provider_label()} value={selectedProvider(form.state.values.provider)?.label ?? form.state.values.provider ?? m.onboarding_not_set()} />
                    <SummaryRow label={m.onboarding_model_label()} value={form.state.values.model || m.onboarding_not_set()} />
                    <SummaryRow label={m.onboarding_workspace_label()} value={form.state.values.workspace || m.onboarding_not_set()} />
                    <SummaryRow label={m.onboarding_check_password()} value={form.state.values.password ? m.onboarding_password_summary_set() : settings.password_enabled ? m.onboarding_check_password_enabled() : m.onboarding_check_password_disabled()} />
                  </RowList>
                  <p className="text-xs text-muted">{m.onboarding_finish_help()}</p>
                </div>
              )}
              <div className="mt-auto flex items-center justify-between gap-2 pt-4">
                <Button variant="ghost" onClick={() => { void skip() }} id="onboardingSkipBtn">{m.onboarding_skip()}</Button>
                <div className="flex gap-2">
                  {step > 0 && <Button onClick={() => setStep(step - 1)} id="onboardingBackBtn">{m.onboarding_back()}</Button>}
                  <Button variant="primary" type="submit" disabled={busy} id="onboardingNextBtn">{key === 'finish' ? m.onboarding_open() : m.onboarding_continue()}</Button>
                </div>
              </div>
            </form>
          )}
        </section>
      </div>
      <Toaster />
    </main>
  )
}

const NOTICE_TONE: Record<NonNullable<Notice>['kind'], string> = { success: 'text-text', warn: 'text-warning', info: 'text-muted' }

/** One system check: a leading state dot, the check's name, then its status in muted words (§7). */
function Check({ ok, muted, label, value }: { ok: boolean; muted?: boolean; label: string; value: string }) {
  const state: DotState = ok ? 'ok' : muted ? 'idle' : 'warning'
  return (
    <Row compact className="items-center gap-x-2 text-sm" data-check-state={state}>
      <Dot state={state} />
      <span className="font-medium text-text">{label}</span>
      <span className="text-muted">{value}</span>
    </Row>
  )
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <Row compact className="text-sm">
      <span className="font-medium text-text">{label}</span>
      <span className="min-w-0 break-words text-muted">{value}</span>
    </Row>
  )
}
