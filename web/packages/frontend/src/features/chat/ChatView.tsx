import type { OwnerActionRequest, MessageReactionView, ReactionState } from '@maudecode/talaria-web-contracts'
import { useResourceEffects, useResourceMutation, withEffect, withEffects } from '../sessions/useResourceMutation'
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { m } from '../../paraglide/messages.js'
import { cn } from '../../ui/cn'
import { MAIN_VIEW } from '../../shell/AppShell'
import { Monitor, PanelRight, TerminalSquare } from 'lucide-react'

import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { invalidateSessionQueries } from '../../api/sessionQueries'
import { useBootstrap } from '../../app/bootstrap'
import { useExecutionModesQuery, useProjectsQuery, useSettingsQuery, useWorkspacesQuery } from '../../app/queries'
import { reasoningResource, speedResource, useReasoningDisplayChoice, useReasoningQuery, useSetChatSpeed, useSetReasoningDisplay, useSetReasoningEffort } from '../composer/reasoning'
import type { Session } from '@maudecode/talaria-web-contracts'
import { configureStream, cancelTurn, getStreamContext, startTurn } from '../../stream/connection'
import { dispatch, getTurnIntent, useTurnIntent } from '../../stream/store'
import { isTerminal, runStart, type LiveTurn } from '../../stream/reducer'
import { useTranscript, type VisibleMessage } from './useTranscript'
import { chosenFields, useSessionUpdate, useSessionWrite } from './useSessionUpdate'
import { transcriptCut, useEditMessage } from './useEditMessage'
import { Transcript } from './Transcript'
import { SwapText } from '../../ui/SwapText'
import { useSessionTitle } from '../sessions/useSessionTitle'
import { TranscriptSkeleton } from './TranscriptSkeleton'
import { Composer, turnRequest, type DraftHandover } from '../composer/Composer'
import { promptCacheLabel, reasoningLevelLabel, speedTierLabel, type ChatSpeed, type ServiceTier } from '../composer/chips'
import { currentLocale } from '../../i18n/runtime'
import { composerStateId, enqueue, useQueuedTurns, type QueuedTurn } from '../composer/queue'
import { returnToComposer } from '../composer/composerReturn'
import { ApprovalCards } from './ApprovalCard'
import { ClarifyCard } from './ClarifyCard'
import { ConnectCard } from '../connectors/ConnectCard'
import { useClarify, useClarifyHead } from './useClarify'
import { VaultPromptCard, useVaultPrompt } from './VaultPromptCard'
import { useMarkViewed } from './useMarkViewed'
import { setWatchingRun } from '../presence/presence'
import { TerminalPanelFrame } from '../terminal/TerminalPanelFrame'
import { ScreenViewer } from '../screen/ScreenViewer'
import { onOpenScreenRequest, takeOpenScreenRequest } from '../screen/openScreenRequest'
import { onOpenTerminalRequest, peekOpenTerminalRequest } from '../terminal/openTerminalRequest'
import { ChatSidePanel } from './ChatSidePanel'
import { ChatTaskList } from '../todos/TodosPage'
import { setSidePanelOpen, toggleSidePanel, useShellState } from '../../shell/useShellState'
import { useRuntimeNotices } from '../notices/useRuntimeNotices'
import { decisionReviewNotice } from '../decisions/reviewStatus'
import { worktreeNotice } from './worktreeNotice'
import { dismissToast, showRichToast, showToast } from '../toast/toast'
import { requestOpenCheckpoints } from '../workspace/openCheckpointsRequest'
import { requestOpenFile } from '../workspace/openFileRequest'
import { OpenFileContext } from './render/OpenFileContext'
import { showErrorToast } from '../toast/errorToast'
import { isApiError } from '../../schemas/common'
import { ErrorState, formatDate, formatUsd } from '../../ui/States'
import { readPersisted, removePersisted, writePersisted } from '../../lib/persisted'
import type { ActivityMode } from './blocks/Worklog'
import { createSessionNow, useCreationId } from '../sessions/useNewChat'
import { SessionReferences } from '../sessions/SessionReferences'
import type { AcceptedSourceReference, ExecutionMode } from '@maudecode/talaria-web-contracts'
import { WorktreeRemoveDialog } from '../sessions/WorktreeRemoveDialog'
import { HandoffDialog } from './HandoffDialog'
import { beginDock, playDock, requestScroll } from './sendMotion'
import { bindFirstSend, ownsFirstSend, useFirstSend } from './firstSend'

const TerminalPanel = lazy(() => import('../terminal/TerminalPanel').then((module) => ({ default: module.TerminalPanel })))

// Text and replay cursors belong to the transcript. Every other turn field still updates chat controls.
const TEXT_FIELDS = new Set<keyof LiveTurn>(['segments', 'reasoningText', 'reasoningTitles', 'lastEventId', 'lastSeq'])
function sameTurnControls(previous: LiveTurn | null, next: LiveTurn | null): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  return (Object.keys(next) as (keyof LiveTurn)[]).every((key) => TEXT_FIELDS.has(key) || Object.is(previous[key], next[key]))
}

const closeSidePanel = () => setSidePanelOpen(false)

type AdmissionRequest = Extract<OwnerActionRequest, { admission_id: string }>
const reactionResource = (sid: string, row: number) => `reaction:${sid}:${row}`
const admissionResource = (sessionId: string, admissionId: string) => `owner-admission:${sessionId}:${admissionId}`

export function ChatView({ sessionId, fromTitle = null }: { sessionId: string | null; fromTitle?: string | null }) {
  const bootstrap = useBootstrap()
  const qc = useQueryClient()
  const { mutate: renameSession } = useResourceMutation({ resource: () => `session:${sessionId}`, effect: (title: string) => ({ fields: { title } }), mutationFn: (title) => { if (!sessionId) throw new Error(m.error_generic()); return api.renameSession(sessionId, title) }, onError: (e) => showErrorToast(e) })

  const navigate = useNavigate()
  const settings = useSettingsQuery()
  const { query, session, rows, base, live, truncated, loadOlder, loadingOlder, olderError, refresh } = useTranscript(sessionId, sameTurnControls)
  // Edit, /clear and /undo show their cut at once; the reread of the session confirms it.
  const cutFrom = useResourceEffects<number>()[transcriptCut(sessionId ?? '')]?.value
  const reactionEffects = useResourceEffects<ReactionState>()
  const reasoningDisplay = useReasoningDisplayChoice()
  const showReasoning = reasoningDisplay ? reasoningDisplay === 'show' : session?.show_reasoning !== false
  const reactionRows = rows.map((row) => {
    const view = row.message.reaction_view
    if (!view) return row
    const state = reactionEffects[reactionResource(sessionId ?? '', view.row_id)]?.value
    return state ? { ...row, message: { ...row.message, reaction_view: { ...view, state } } } : row
  })
  const shownRows = typeof cutFrom === 'number' ? reactionRows.filter((row) => row.index < cutFrom) : reactionRows
  const lastExchange = [...rows].reverse().find((row) => row.message.role === 'user')?.index
  // TAL-2152: a rename or a new compaction reads the outline again; nothing else does.
  const outline = sessionId && session && settings.data?.show_conversation_outline === true ? { revision: JSON.stringify([session.title, rows.findLast((row) => row.message._marker_kind === 'context_compaction')?.key ?? null]) } : undefined
  const intent = useTurnIntent(sessionId)
  const { onEdit, dialog: editDialog, operation, runHistory } = useEditMessage(sessionId, refresh)
  const clarify = useClarify(sessionId, live)
  const vaultPrompt = useVaultPrompt(sessionId, live)
  const { query: promptQuery } = useClarifyHead(sessionId, live)
  const withdrawn = intent.send || intent.stop ? null : live?.withdrawn !== undefined ? live.withdrawn : promptQuery.data?.withdrawn
  const withdrawalText = withdrawn ? {
    approval: { timeout: m.approval_withdrawn_timeout, stopped: m.approval_withdrawn_stopped, shutdown: m.approval_withdrawn_shutdown },
    clarify: { timeout: m.clarify_withdrawn_timeout, stopped: m.clarify_withdrawn_stopped, shutdown: m.clarify_withdrawn_shutdown },
  }[withdrawn.kind][withdrawn.reason]() : null
  useMarkViewed(sessionId, !session?.owner_attachment && (query.isFetchedAfterMount || (query.isSuccess && !query.isStale)), live && isTerminal(live.status) ? live.streamId : null)
  const watchingRun = !!live && !isTerminal(live.status)
  useEffect(() => {
    setWatchingRun(watchingRun)
    return () => setWatchingRun(false)
  }, [sessionId, watchingRun])
  // TAL-2156: collapsed keeps the pane mounted (its shell and scrollback) behind its header; device-local, per chat.
  const [terminal, setTerminal] = useState<'closed' | 'open' | 'collapsed'>('closed')
  const terminalOpen = terminal !== 'closed'
  const [dismissedApproval, setDismissedApproval] = useState<string | undefined>()
  const onToggleTerminal = () => setTerminal((t) => t === 'closed' ? 'open' : 'closed')
  // TAL-2201: the host terminal is owner-only; a session without owner authority gets no way to open it.
  const canOpenTerminal = bootstrap.auth.can_manage_server
  // TAL-1974: a `terminal_open` card opens this session's pane, expanded; the pane takes the request and focuses itself.
  useEffect(() => onOpenTerminalRequest(() => { if (sessionId && peekOpenTerminalRequest(sessionId)) setTerminal('open') }), [sessionId])
  // TAL-2380: the profile's screen viewer, from the header or a live computer row; each opening rereads the screen's state.
  const [screenOpen, setScreenOpen] = useState(false)
  const openScreen = (sid: string) => { setScreenOpen(true); void qc.invalidateQueries({ queryKey: keys.sessions.detail(sid) }) }
  useEffect(() => onOpenScreenRequest(() => {
    if (!sessionId || !takeOpenScreenRequest(sessionId)) return
    setScreenOpen(true)
    void qc.invalidateQueries({ queryKey: keys.sessions.detail(sessionId) })
  }), [sessionId, qc])
  const { sidePanelOpen } = useShellState()
  const [queued, setQueued] = useQueuedTurns(composerStateId(session))
  const onQueue = (entry: QueuedTurn) => setQueued((q) => enqueue(q, entry))
  const draining = useRef(false)
  const [failedQueued, setFailedQueued] = useState<string | null>(null)
  // Choices made on the unsaved chat (no session yet) apply when the session is created.
  const [pending, setPending] = useState<{ model?: string; model_provider?: string | null; workspace?: string; enabled_toolsets?: string[] | null; execution_mode?: ExecutionMode; source_references?: AcceptedSourceReference[] }>({})
  const search = useSearch({ strict: false })
  const focusKey = search.msg
  // TAL-1032: a project quick-create starts the unsaved chat on the project's server-resolved defaults.
  const projectId = sessionId ? null : search.project ?? null
  const projects = useProjectsQuery(!!projectId)
  const project = projectId ? projects.data?.projects.find((p) => p.project_id === projectId) : undefined
  const draftKey = `${bootstrap.profile?.name ?? ''}\0${projectId ?? ''}`
  const [draft, setDraft] = useState(draftKey)
  if (draft !== draftKey) { setDraft(draftKey); setPending({}) }
  // The project's defaults show until the user picks otherwise; only the picks are sent, so the server applies its own.
  const shownChoices = { ...(project?.model ? { model: project.model_option_id ?? project.model, model_provider: project.model_provider ?? null } : {}), ...(project?.default_workspace ? { workspace: project.default_workspace } : {}), ...pending }
  const creation = useCreationId(pending)
  const executionModes = useExecutionModesQuery(!sessionId)
  const canReference = executionModes.data?.modes.find((mode) => mode.mode === (pending.execution_mode ?? 'normal'))?.can_reference === true

  useEffect(() => {
    configureStream({ queryClient: qc, onCompressed: (sid, next) => { if (sid === sessionId) void navigate({ to: '/session/$sessionId', params: { sessionId: next } }) } })
  }, [qc, navigate, sessionId])

  const yoloSessionId = session && !session.owner_attachment ? sessionId : null
  // Read again on every visit: YOLO can change from the CLI or another tab.
  const yoloQuery = useQuery({ queryKey: keys.yolo(yoloSessionId ?? ''), queryFn: () => api.fetchSessionYolo(yoloSessionId ?? ''), enabled: !!yoloSessionId, retry: false, staleTime: 0 })
  const yoloEffect = useResourceEffects<boolean>()[`yolo:${sessionId}`]
  // TAL-2551: only this session's own write or a boolean the server read under its key is known; anything else is null.
  const yoloRead: unknown = yoloSessionId ? yoloQuery.data?.yolo_enabled : undefined
  const yoloKnown = typeof yoloEffect?.value === 'boolean' ? yoloEffect.value : typeof yoloRead === 'boolean' ? yoloRead : null
  const yoloOn = yoloSessionId ? yoloKnown === true : false

  // Queue drain: when the live turn settles, send the next queued message. A queue a reload restored onto a session
  // whose run ended meanwhile has no turn to settle; the server reporting no active stream starts it instead.
  // An unconfirmed queued send left the queue for its own chip, so nothing sends it from both (TAL-3608).
  const unconfirmedQueueId = intent.send?.uncertain ? intent.send.queueId : undefined
  useEffect(() => { if (unconfirmedQueueId) setQueued((q) => q.filter((t) => t.id !== unconfirmedQueueId)) }, [unconfirmedQueueId, setQueued])
  useEffect(() => {
    // Read live: a send restored in this same commit is not in `intent` yet.
    if (!sessionId || !session || session.owner_attachment?.can_submit === false || intent.send || getTurnIntent(sessionId).send || intent.stop || operation || (live ? !isTerminal(live.status) : session.active_stream_id)) return
    const next = queued[0]
    if (!next || draining.current || failedQueued === next.id) return
    // One drain in flight at a time; the item leaves the queue only once its turn has started, so a
    // failed start keeps it and a re-render mid-request cannot start the next item concurrently.
    draining.current = true
    const scope = getStreamContext()
    void startTurn({ sessionId, message: next.text, queueId: next.id, request: { ...next.request, ...(next.attachments.length ? { attachments: next.attachments } : {}) } })
      // External-store queue updates notify synchronously; release before publishing the next queue.
      .finally(() => { draining.current = false })
      .then(() => { if (scope === getStreamContext()) setQueued((q) => q.filter((t) => t.id !== next.id)) })
      .catch((e: unknown) => { if (scope !== getStreamContext()) return; setFailedQueued(next.id); showErrorToast(e) })
  }, [sessionId, session, queued, live, setQueued, intent, operation, failedQueued])

  const ensureSession = async (onCreated?: (sessionId: string) => void): Promise<Session> => {
    if (session) return session
    const scope = getStreamContext()
    const created = await createSessionNow({ ...(!projectId && settings.data?.default_workspace ? { workspace: settings.data.default_workspace } : {}), ...pending, ...(projectId ? { project_id: projectId } : {}), profile: bootstrap.profile?.name ?? 'default', request_id: creation.next() })
    creation.settle()
    if (scope !== getStreamContext()) throw new DOMException('Context changed', 'AbortError')
    onCreated?.(created.session_id)
    qc.setQueryData(keys.sessions.detail(created.session_id), { session: created })
    bindFirstSend(created.session_id)
    await navigate({ to: '/session/$sessionId', params: { sessionId: created.session_id }, replace: true })
    return created
  }

  const [removingWorktree, setRemovingWorktree] = useState(false)
  const [handingOff, setHandingOff] = useState(false)
  const onRemoveWorktree = () => setRemovingWorktree(true)
  // TAL-605: a new conversation in its own git worktree of the chosen workspace; the server creates the worktree.
  const newWorktreeChat = async (workspace: string | undefined) => {
    try {
      const created = await createSessionNow({ ...pending, ...(workspace ? { workspace } : {}), ...(projectId ? { project_id: projectId } : {}), profile: bootstrap.profile?.name ?? 'default', worktree: true, request_id: creation.next() })
      qc.setQueryData(keys.sessions.detail(created.session_id), { session: created })
      void invalidateSessionQueries(qc, created.session_id)
      showToast(m.workspace_worktree_created())
      await navigate({ to: '/session/$sessionId', params: { sessionId: created.session_id } })
    } catch (e) {
      showToast(m.workspace_worktree_failed() + (e instanceof Error ? e.message : String(e)), 4000, 'error')
    }
  }
  const onNewWorktreeChat = (workspace: string | undefined) => { void newWorktreeChat(workspace) }

  const { updateSession, updateReasoning, dialog: modelDialog, notice: modelNotice, confirming, confirmingReasoning } = useSessionUpdate(sessionId, refresh, session?.owner_attachment)
  // TAL-1647: reasoning effort is each chat's own server state, keyed on the chat and refetched when its model changes.
  // TAL-2078: a chat not created yet reads the profile default for the model it will start on; with no model of its own
  // that is the key Settings uses.
  const reasoningModel = sessionId ? session?.model : shownChoices.model
  const reasoningProvider = sessionId ? session?.model_provider : shownChoices.model_provider
  const reasoningKey = keys.reasoning(sessionId, reasoningModel, reasoningProvider)
  const reasoningQuery = useReasoningQuery(sessionId, reasoningModel, reasoningProvider, sessionId ? !!session && !session.owner_attachment : true)
  // TAL-1319: an owner chat's level comes with its session from the owner; the profile's is never shown for it.
  const ownerReasoning = session?.owner_attachment?.reasoning_control
  const reasoningStatus = session?.owner_attachment ? ownerReasoning : reasoningQuery.data
  const effects = useResourceEffects<string | null>()
  const reasoningEffect = effects[reasoningResource(reasoningKey)]
  const ownerPick = effects[`session:${sessionId}`]?.fields
  // The chosen effort shows at once; the server's answer replaces it.
  const reasoning = ownerPick && 'reasoning_effort' in ownerPick ? ownerPick.reasoning_effort as string | null
    : confirmingReasoning ?? (reasoningEffect && 'value' in reasoningEffect ? reasoningEffect.value ?? null : reasoningStatus?.reasoning_effort || null)
  const reasoningLevels = reasoningStatus?.effort_options
  const reasoningSupported = reasoningStatus?.supports_reasoning_effort !== false || reasoningStatus.supports_thinking_toggle === true
  const sendReasoning = useSetReasoningEffort((status) => showToast(`${m.composer_control_reasoning()}: ${status.reasoning_effort ? reasoningLevelLabel(status.reasoning_effort) : m.reasoning_default()}`)).mutate
  // Capture the chat and model fields, not the query's escaping key array, so the compiler keeps this handler stable; the
  // answer and the optimistic value stay on the chat that was asked, whichever chat is open when it lands.
  const setReasoning = (level: string | null) => {
    if (ownerReasoning?.actions.includes(level === null ? 'reset' : 'set')) updateReasoning(level)
    else sendReasoning({ key: keys.reasoning(sessionId, reasoningModel, reasoningProvider), level })
  }
  const { mutate: setReasoningDisplay } = useSetReasoningDisplay()
  // TAL-1423: the chat's speed is its own server state on the same key; an owner chat's status carries none, so it shows no speed.
  const speedEffect = effects[speedResource(reasoningKey)]
  const speedTiers = session?.owner_attachment ? undefined : reasoningQuery.data?.supported_speed_tiers
  const sendSpeed = useSetChatSpeed((status) => {
    const tier = status.supported_speed_tiers?.find((t) => t.service_tier === status.service_tier)
    if (tier) showToast(`${m.settings_model_speed()}: ${speedTierLabel(tier)}`)
  }).mutate
  const speed: ChatSpeed | undefined = sessionId && speedTiers?.length ? {
    value: (speedEffect?.value as ServiceTier | undefined) ?? reasoningQuery.data?.service_tier ?? 'default',
    tiers: speedTiers,
    onChange: (tier) => { sendSpeed({ key: keys.reasoning(sessionId, reasoningModel, reasoningProvider), sid: sessionId, tier }) },
  } : undefined

  // Session controls (toolsets, personality) show the choice at once; the reread of the session confirms it.
  const sessionWrite = useSessionWrite({
    fields: ({ fields }: { sid: string; fields: Record<string, unknown>; run: () => Promise<unknown> }) => fields,
    mutationFn: ({ run }) => run(),
    onError: showErrorToast,
  })
  const sendSessionWrite = sessionWrite.mutate

  // An owner input the user cancels, discards or steers leaves the queue at once, and an edit shows its new text;
  // a refusal brings it back. Retry is executed by the server, so it waits.
  const admissionWrite = useResourceMutation({
    resource: (request: AdmissionRequest) => admissionResource(request.session_id, request.admission_id),
    queryKey: keys.sessions.all, readKeys: (request) => [{ queryKey: keys.sessions.detail(request.session_id), exact: true }],
    effect: (request) => request.action === 'replace_queued' ? { fields: { text: request.text } } : { remove: true },
    mutationFn: (request) => api.ownerAction(request),
  })
  const sendAdmission = admissionWrite.mutateAsync
  const onOwnerAction = async (request: OwnerActionRequest) => {
    if (!sessionId || request.session_id !== sessionId) return
    const scope = getStreamContext()
    try {
      const result = request.action === 'cancel' || request.action === 'steer_queued' || request.action === 'replace_queued' || request.action === 'discard' ? await sendAdmission(request) : await api.ownerAction(request)
      if (scope !== getStreamContext()) return
      await refresh(result.session)
      if (scope === getStreamContext() && result.draft !== undefined) returnToComposer(sessionId, result.draft)
    } catch (error) {
      if (scope === getStreamContext()) showErrorToast(error)
      throw error
    }
  }

  const onModelChange = (model: string, provider: string | null, ownerPayload?: Parameters<typeof updateSession>[1]) => { if (!sessionId) { setPending((p) => ({ ...p, model, model_provider: provider })); return } updateSession({ model, model_provider: provider }, ownerPayload) }
  // TAL-2155: when the server starts a new chat for the chosen workspace instead, the composer's draft moves there with the user.
  const onWorkspaceChange = (path: string, draft?: DraftHandover) => {
    if (!sessionId) { setPending((p) => ({ ...p, workspace: path })); return }
    updateSession({ workspace: path }, undefined, undefined, (next) => {
      draft?.handTo(next)
      void invalidateSessionQueries(qc, next)
      void navigate({ to: '/session/$sessionId', params: { sessionId: next } })
    })
  }
  const onExecutionModeChange = (mode: ExecutionMode) => {
    const canReference = executionModes.data?.modes.find((option) => option.mode === mode)?.can_reference === true
    setPending((p) => ({ ...p, execution_mode: mode, ...(canReference ? {} : { source_references: [] }) }))
  }
  const onToolsetsChange = (toolsets: string[] | null) => { if (!sessionId) { setPending((p) => ({ ...p, enabled_toolsets: toolsets })); return } sendSessionWrite({ sid: sessionId, fields: { enabled_toolsets: toolsets }, run: () => api.setSessionToolsets(sessionId, toolsets) }) }
  const yoloWrite = useResourceMutation({
    resource: ({ sid }: { sid: string; on: boolean }) => `yolo:${sid}`, queryKey: ['yolo'], readKeys: ({ sid }) => [{ queryKey: keys.yolo(sid), exact: true }], effect: ({ on }) => ({ value: on }),
    mutationFn: ({ sid, on }) => api.setSessionYolo(sid, on),
    onSuccess: (r, { sid }) => { qc.setQueryData(keys.yolo(sid), r) },
    onError: (e) => showErrorToast(e),
  })
  const sendYolo = yoloWrite.mutate
  // An unknown mode is never inverted into a write: a failed or unfinished read could otherwise enable auto-approval.
  const onToggleYolo = () => { if (!sessionId) return; if (yoloKnown === null) { showErrorToast(new Error(m.yolo_unknown())); return } sendYolo({ sid: sessionId, on: !yoloKnown }) }

  // Regenerate, `/retry`, and the error notice's Retry: the server drops the last exchange, then its prompt and files are resent.
  // One at a time: a second retry while the first is pending would drop the exchange before it too.
  // Read through a ref: the session object changes on every turn start, end and notices frame, and the row actions
  // built on this callback must not, or every settled row renders again (TAL-1388).
  const sessionRef = useRef(session)
  useLayoutEffect(() => { sessionRef.current = session }, [session])
  const onRegenerate = async () => {
    const session = sessionRef.current
    if (!sessionId || !session) return false
    return runHistory(m.history_retrying(), async (current) => {
      const r = await api.retrySession(sessionId)
      if (!current()) return
      if ('error' in r) { showToast(r.error, 4000, 'error'); return false }
      await refresh(undefined, true)
      if (!current()) return
      const attachments = r.last_user_attachments
      await startTurn({ sessionId, message: r.last_user_prompt, recover: true, request: { ...turnRequest(session, bootstrap.profile?.name ?? 'default'), ...(attachments.length ? { attachments } : {}), retry_token: r.retry_token } })
    })
  }

  // Manual compression: start, poll the job to done/error, then load the compacted session (a new id when the server forks).
  // Leaving the session unmounts this view and stops the poll, so it never navigates from the session shown next.
  // TAL-1006: when the job started (ms): this tab's click until the server's `started_at` arrives.
  const [compressingSince, setCompressingSince] = useState<number | null>(null)
  const compression = useRef<AbortController | null>(null)
  useEffect(() => () => compression.current?.abort(), [])
  // The running job this view follows, by its server start, so a session still reporting it is not followed twice.
  const followed = useRef<number | null>(null)
  /** `start` starts or names the job and gives its server start (epoch seconds); the job is then polled to its end. */
  const followCompression = async (sid: string, start: () => Promise<number | null | undefined>) => {
    const { signal } = (compression.current = new AbortController())
    setCompressingSince(Date.now())
    // A rejected follow rather than try/finally: React Compiler cannot lower `finally` or a `throw` inside `try`.
    const follow = async () => {
      const startedAt = await start()
      signal.throwIfAborted()
      followed.current = startedAt ?? null
      setCompressingSince(runStart(startedAt, Date.now(), Date.now()))
      for (let i = 0; i < 600; i++) {
        await new Promise((r) => setTimeout(r, 1000))
        signal.throwIfAborted()
        const st = await api.compressStatus(sid)
        signal.throwIfAborted()
        if (st.status === 'running') continue
        if (st.status === 'error') throw new Error(st.error ?? m.compress_failed_label())
        if (st.status === 'idle') throw new Error(m.compress_failed_label())
        const next = st.session?.session_id ?? st.session_id ?? sid
        showToast(m.compress_complete_label())
        void invalidateSessionQueries(qc, next)
        if (next !== sid) await navigate({ to: '/session/$sessionId', params: { sessionId: next } })
        else await refresh()
        return
      }
      throw new Error(m.compress_failed_label())
    }
    await follow().catch((e: unknown) => { if (!signal.aborted) showToast(e instanceof Error ? e.message : String(e), 5000, 'error') })
    setCompressingSince(null)
  }
  const runCompression = (sid: string) => followCompression(sid, async () => (await api.compressSession(sid)).started_at)
  // TAL-1006: a manual job the session reports running (started in another tab, or before this view opened) shows and
  // is followed here as well.
  const runningJob = session && !session.active_stream_id ? (session.compression_started_at ?? null) : null
  useEffect(() => {
    if (!sessionId || runningJob === null || compressingSince !== null || followed.current === runningJob) return
    void followCompression(sessionId, () => Promise.resolve(runningJob))
  }, [sessionId, runningJob, compressingSince, followCompression])

  const onLocalCommand = async (name: string, args: string, draft?: DraftHandover): Promise<boolean | 'refused'> => {
    switch (name) {
      case 'stop': if (sessionId) await cancelTurn(sessionId); return true
      case 'new': removePersisted('hermes-webui-session'); await navigate({ to: '/', search: { action: 'new-chat' } }); return true
      case 'clear': if (sessionId) return await runHistory(m.history_clearing(), async (current) => { const r = await api.clearSession(sessionId); if (current()) await refresh(r.session) }, 0) ? true : 'refused'; return true
      case 'terminal': onToggleTerminal(); return true
      case 'title': if (sessionId && args) renameSession(args); return true
      case 'retry': if (sessionId) return await onRegenerate() ? true : 'refused'; return true
      case 'undo': if (sessionId) return await runHistory(m.history_undoing(), async (current) => { const r = await api.undoSession(sessionId); if (!current()) return; if ('error' in r) throw new Error(r.error); await refresh(undefined, true); showUndoChangedFiles(sessionId, r.changed_files, () => navigate({ to: '/session/$sessionId', params: { sessionId } })) }, lastExchange) ? true : 'refused'; return true
      case 'compress': if (sessionId) { void runCompression(sessionId) } return true
      case 'usage': {
        if (!sessionId) return true
        const u = await api.fetchSessionUsage(sessionId)
        const locale = currentLocale()
        const cache = promptCacheLabel(u.prompt_cache, locale)
        showToast([m.usage_tokens_in_out({ input: (u.input_tokens ?? 0).toLocaleString(locale), output: (u.output_tokens ?? 0).toLocaleString(locale) }), ...(u.estimated_cost ? [formatUsd(u.estimated_cost, locale, 4)] : []), ...(cache ? [cache.full] : [])].join(' · '), 4000)
        return true
      }
      case 'yolo': onToggleYolo(); return true
      case 'handoff': if (sessionId) setHandingOff(true); return true
      case 'branch': if (sessionId) { const r = await api.branchSession(sessionId); void invalidateSessionQueries(qc, r.session_id); await navigate({ to: '/session/$sessionId', params: { sessionId: r.session_id } }) } return true
      case 'reasoning': {
        const arg = args.trim().toLowerCase()
        if (!arg) { showToast(`${m.composer_control_reasoning()}: ${reasoning === null ? m.reasoning_default() : reasoningLevelLabel(reasoning)}`, 4000); return true }
        if (arg === 'show' || arg === 'on' || arg === 'hide' || arg === 'off') { setReasoningDisplay(arg === 'show' || arg === 'on' ? 'show' : 'hide'); return true }
        setReasoning(arg === 'default' ? null : arg)
        return true
      }
      case 'model': {
        if (!args) return true
        const scope = getStreamContext()
        const { model, model_provider, owner_payload } = await api.modelCommand({ ...(sessionId ? { session_id: sessionId } : {}), args, current_model: (sessionId ? session?.model : shownChoices.model) ?? null })
        if (scope === getStreamContext()) onModelChange(model, model_provider, owner_payload)
        return true
      }
      case 'workspace': if (args) onWorkspaceChange(args, draft); return true
      case 'personality': {
        // TAL-612: alone it lists the personalities and changes nothing.
        if (args) { if (sessionId) sendSessionWrite({ sid: sessionId, fields: { personality: args }, run: () => api.setPersonality(sessionId, args) }); return true }
        try {
          const { personalities } = await api.fetchPersonalities()
          if (!personalities.length) showToast(m.no_personalities(), 4000)
          else showRichToast({ id: 'personalities', title: m.available_personalities(), text: personalities.map((p) => p.name).join(' · '), ttl: 8000, kind: 'info', dismissible: true, actions: [] })
        } catch { showToast(m.personalities_load_failed(), 4000, 'error') }
        return true
      }
      case 'goal': if (sessionId) { const r = await api.goalCommand(sessionId, args); showToast(r.message ?? (r.goal?.text ?? m.done())); await refresh() } return true
      case 'status': if (sessionId) { const s = await api.fetchSessionStatus(sessionId); showToast(`${s.model ?? ''} · ${s.message_count ?? 0} msgs · ${s.agent_running ? m.status_streaming() : m.done()}`, 4000) } return true
      case 'help': await navigate({ to: '/settings/$section', params: { section: 'about' } }); return true
      case 'skills': await navigate({ to: '/skills' }); return true
      case 'use': return false
      default: return false
    }
  }

  const reactionWrite = useResourceMutation({
    resource: (request: { rowId: number; action: MessageReactionView['actions'][number] }) => reactionResource(sessionId ?? '', request.rowId),
    exclusive: true, queryKey: keys.sessions.all,
    readKeys: () => [{ queryKey: keys.sessions.detail(sessionId ?? ''), exact: false }],
    effect: ({ action }) => ({ value: action.result }),
    mutationFn: ({ rowId, action }) => {
      if (!sessionId) throw new Error(m.error_generic())
      return api.ownerAction({ session_id: sessionId, action: 'react', row_id: rowId, emoji: action.emoji })
    },
    onError: (error) => showErrorToast(error),
  })
  const sendReaction = reactionWrite.mutate
  const onReact = (row: VisibleMessage, action: MessageReactionView['actions'][number]) => {
    if (sessionId && row.message.reaction_view) sendReaction({ rowId: row.message.reaction_view.row_id, action })
  }

  const onBranch = async (row: VisibleMessage) => {
    if (!sessionId) return
    try {
      const r = await api.branchSession(sessionId, row.message.message_id)
      void invalidateSessionQueries(qc, r.session_id)
      await navigate({ to: '/session/$sessionId', params: { sessionId: r.session_id } })
    } catch (error) {
      showErrorToast(error)
      // The row can be gone from the chat: read it again so the next choice is a current row.
      void invalidateSessionQueries(qc, sessionId, { list: false })
    }
  }

  // A canonical owner's open operation restores from the session view; its stream's frames take over once attached.
  const connectCard = live?.connectCard ?? session?.owner_attachment?.connection ?? null
  const canQuote = !clarify && !!session && (!session.read_only || session.owner_attachment?.can_submit === true)
  const actions = ({
    ...(sessionId && canQuote ? { onQuoteSelection: (text: string) => returnToComposer(sessionId, text, 'quote') } : {}),
    onReact,
    ...(session?.read_only ? {} : { onEdit: (row: VisibleMessage, text: string) => { void onEdit(row, text) }, onRegenerate: () => { void onRegenerate() } }),
    ...(session?.can_branch ? { onBranch: (row: VisibleMessage) => { void onBranch(row) } } : {}),
  })

  const mode = (settings.data?.chat_activity_display_mode as ActivityMode | undefined) ?? 'compact_worklog'
  const assistantName = session?.assistant_name ?? bootstrap.assistant_name
  const resourceEffects = useResourceEffects()
  const sessionEffect = resourceEffects[`session:${sessionId}`]
  const shownSession = session && withEffect(session, sessionEffect)
  // The composer shows a pick awaiting confirmation and the owner inputs as the user's pending actions leave them.
  const composerSession = (() => {
    if (!shownSession) return null
    const owner = shownSession.owner_attachment
    const admissions = owner && withEffects(owner.admissions, (admission) => admissionResource(shownSession.session_id, admission.admission_id), resourceEffects)
    if (!confirming && (!owner || admissions?.length === owner.admissions.length && admissions.every((a, i) => a === owner.admissions[i]))) return shownSession
    // TAL-1531: an input the user's pending action removed leaves the server's count with its row.
    return { ...shownSession, ...(confirming ? chosenFields(confirming) : {}), ...(owner && admissions ? { owner_attachment: { ...owner, admissions, queued_input_count: Math.max(0, owner.queued_input_count - (owner.admissions.length - admissions.length)) } } : {}) }
  })()
  // Until the transcript arrives the header shows the title the sidebar already has for this session.
  const title = useSessionTitle(sessionId, bootstrap.bot_name)
  // TAL-639: an existing chat names only its own workspace, none until its record loads, so the Files page and
  // terminal never mount on the default and remount; the default stands in only for the unsaved chat.
  const workspace = sessionId ? session?.workspace : settings.data?.default_workspace
  const workspaces = useWorkspacesQuery()
  // TAL-303: the server names the workspace: the session's own label, else the default workspace's registry entry.
  const wsLabel = session ? session.workspace_name : workspaces.data?.workspaces.find((w) => w.path === workspace)?.name
  // TAL-978: the model that answered after a fallback, else the configured one.
  const meta = [session?.served_model ?? session?.model, session?.message_count !== undefined ? m.session_meta_messages({ n: session.message_count }) : null, session?.updated_at ? formatDate(session.updated_at) : null].filter(Boolean).join(' · ')

  // Composer placement. A session is assumed to have content until the transcript says otherwise;
  // only a session remembered as empty (legacy `hermes-webui-session-empty`) opens in the hero layout
  // before its transcript has loaded, so the composer never starts mid-screen and slides down.
  // A first send in flight has already left the hero (sendMotion.ts).
  const knownEmpty = !sessionId || readPersisted('hermes-webui-session-empty') === sessionId
  const firstSend = useFirstSend()
  const pendingUserText = intent.send && (!intent.send.error || intent.send.uncertain || intent.send.recover) ? intent.send.text : firstSend && !firstSend.failed && ownsFirstSend(firstSend, sessionId) ? firstSend.text : undefined
  const hero = !terminalOpen && !live && pendingUserText === undefined && (!sessionId || (query.isSuccess ? rows.length === 0 : knownEmpty))
  useEffect(() => {
    if (!sessionId || !query.isSuccess) return
    if (rows.length === 0) writePersisted('hermes-webui-session-empty', sessionId)
    else if (readPersisted('hermes-webui-session-empty') === sessionId) removePersisted('hermes-webui-session-empty')
  }, [sessionId, query.isSuccess, rows.length])

  const onRetry = () => { void onRegenerate() }
  const runtime = useRuntimeNotices({ live, onRetry, compressingSince, agentNotices: session?.notices, goal: session?.goal })
  const missingWorktree = worktreeNotice(session)
  const notices = [
    ...runtime.notices,
    ...(withdrawalText && !live?.approval && !clarify && !vaultPrompt ? [{ id: 'prompt-withdrawal', content: <span role="status">{withdrawalText}</span> }] : []),
    ...(modelNotice ? [modelNotice] : []),
    ...(operation ? [{ id: 'history', content: <span role="status">{operation}</span> }] : []),
    ...(missingWorktree ? [missingWorktree] : []),
    ...(session?.owner_attachment?.restarting ? [{ id: 'owner-restarting', content: <span role="status">{m.owner_restarting()}</span> }] : []),
    // TAL-1964: the session's open decision review until it is submitted or cancelled.
    ...(session?.decision_review ? [decisionReviewNotice(session.decision_review, (reviewId) => { void navigate({ to: '/decisions/$reviewId', params: { reviewId } }) })] : []),
    ...(failedQueued && queued.some((q) => q.id === failedQueued) ? [{ id: 'queue-failed', tone: 'error' as const, content: m.composer_queue_failed(), action: { label: m.retry(), run: () => setFailedQueued(null) } }] : []),
  ]
  const notFound = query.isError && isApiError(query.error) && query.error.status === 404
  const otherProfile = query.isError && isApiError(query.error) && query.error.status === 409

  // The composer floats over the transcript (T3 Code's composer overlay): centred in the stage as the hero, docked to its
  // bottom otherwise. Its measured height is the transcript's bottom inset (`--composer-h`), and leaving the hero moves
  // it down with a FLIP that a first send's remount resumes (sendMotion.ts).
  const stage = useRef<HTMLDivElement>(null)
  const dock = useRef<HTMLDivElement>(null)
  const heroTop = useRef<number | null>(null)
  useLayoutEffect(() => {
    const stageEl = stage.current
    const dockEl = dock.current
    if (!stageEl || !dockEl) return
    const measure = () => {
      const height = `${dockEl.offsetHeight}px`
      if (stageEl.style.getPropertyValue('--composer-h') !== height) { stageEl.style.setProperty('--composer-h', height); requestScroll('follow') }
      stageEl.style.setProperty('--chat-stage-h', `${stageEl.offsetHeight}px`)
      // The hero centres the card, not the dock: the strip under it and the wrap's padding would lift it off centre.
      const box = dockEl.classList.contains('composer-dock--hero') ? dockEl.querySelector('.composer-box') : null
      if (box) {
        const d = dockEl.getBoundingClientRect()
        const b = box.getBoundingClientRect()
        stageEl.style.setProperty('--composer-hero-shift', `${((d.bottom - b.bottom) - (b.top - d.top)) / 2}px`)
      }
      heroTop.current = dockEl.classList.contains('composer-dock--hero') ? dockEl.getBoundingClientRect().top : null
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(dockEl)
    ro.observe(stageEl)
    return () => ro.disconnect()
  }, [])
  const wasHero = useRef(hero)
  useLayoutEffect(() => {
    const dockEl = dock.current
    if (wasHero.current && !hero && heroTop.current !== null) beginDock(heroTop.current)
    wasHero.current = hero
    heroTop.current = hero && dockEl ? dockEl.getBoundingClientRect().top : null
    if (!hero && dockEl) playDock(dockEl)
  }, [hero])

  return (
    <>
      <div id="mainChat" data-show-reasoning={showReasoning} className={cn(MAIN_VIEW, 'active')}>
        <div className="chat-header flex items-center gap-3 min-h-[52px] px-5 py-1.5 border-b border-border shrink-0 max-[641px]:hidden">
          <div className="chat-header-text min-w-0 flex-1 flex flex-col gap-px">
            <h1 className="chat-header-title m-0 text-[13.5px] font-[550] text-text whitespace-nowrap overflow-hidden text-ellipsis tracking-[-.01em]" id="topbarTitle"><SwapText text={title} initialText={fromTitle ?? title} animate={fromTitle !== null} fixed className="block w-full" /></h1>
            {session && meta && <div className="chat-header-meta hidden text-[11px] text-muted whitespace-nowrap overflow-hidden text-ellipsis font-mono" id="topbarMeta">{meta}</div>}
          </div>
          {/* T3 Code keeps the terminal toggle in the thread header; phones reach it from the composer's overflow menu. */}
          {sessionId && canOpenTerminal && <button type="button" className={cn('icon-btn has-tooltip has-tooltip--left', terminalOpen && 'active')} id="btnTerminalInline" data-tooltip={m.composer_terminal_toggle()} aria-label={m.composer_terminal_toggle()} aria-pressed={terminalOpen} onClick={onToggleTerminal}><TerminalSquare size={16} aria-hidden="true" /></button>}
          {sessionId && session?.screen?.available && <button type="button" className={cn('icon-btn has-tooltip has-tooltip--left', screenOpen && 'active')} id="btnScreen" data-tooltip={m.screen_title()} aria-label={m.screen_title()} aria-pressed={screenOpen} onClick={() => { openScreen(sessionId) }}><Monitor size={16} aria-hidden="true" /></button>}
          {/* TAL-373: the side panel's edge tab is hidden below 901px; tablets open it here, phones from the titlebar. */}
          {sessionId && <button type="button" className={cn('icon-btn chat-header-side-panel has-tooltip has-tooltip--left', sidePanelOpen && 'active')} id="btnSidePanelInline" data-tooltip={m.panel_label()} aria-label={m.panel_label()} aria-pressed={sidePanelOpen} onClick={toggleSidePanel}><PanelRight size={16} aria-hidden="true" /></button>}
        </div>
        {/* The first runtime notice, for screen readers: errors interrupt, everything else waits its turn. */}
        <div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true">{runtime.announcement?.assertive ? runtime.announcement.text : ''}</div>
        <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{runtime.announcement && !runtime.announcement.assertive ? runtime.announcement.text : ''}</div>
        {notFound && <div className="p-4"><ErrorState error={new Error(m.transcript_not_found())} onRetry={() => { void navigate({ to: '/', search: { action: 'new-chat' } }) }} /></div>}
        {otherProfile && <div className="p-4"><ErrorState error={new Error(m.transcript_other_profile({ profile: ((query.error as { body?: { profile?: string } }).body?.profile ?? '') }))} /></div>}
        {query.isError && !notFound && !otherProfile && <div className="p-4"><ErrorState error={query.error} onRetry={() => { void refresh() }} /></div>}
        <div ref={stage} className="chat-stage relative flex flex-1 min-h-0 flex-col">
        {/* TAL-1122: off unless chosen in Settings › Chat; keyed so each chat opens with it closed. */}
        {settings.data?.chat_task_list === true && !query.isError && <ChatTaskList key={sessionId} state={session?.todo_state} />}
        {!query.isError && (
          <OpenFileContext value={sessionId ? requestOpenFile : null}>
            <Transcript
              switching={fromTitle !== null}
              showReasoning={showReasoning}
              disclosureScope={JSON.stringify([bootstrap.profile?.name ?? 'default', sessionId])}
              rows={shownRows}
              live={live}
              subscribeToStream
              assistantName={assistantName}
              mode={mode}
              renderUserMarkdown={!!settings.data?.render_user_markdown}
              autoFollow={settings.data?.auto_scroll_follow !== false}
              sessionId={sessionId ?? undefined}
              focusKey={focusKey}
              actions={actions}
              tts={!!settings.data?.tts_enabled}
              tokenUsage={settings.data?.show_token_usage === true}
              tps={settings.data?.show_tps === true}
              autoRead={settings.data?.tts_auto_read === true}
              truncated={truncated}
              loadedFrom={base}
              onLoadOlder={(retry, beforePrepend) => { void loadOlder(retry, beforePrepend) }}
              loadingOlder={loadingOlder}
              olderError={olderError}
              emptyState={query.isPending && !knownEmpty ? <TranscriptSkeleton /> : null}
              pendingUserText={pendingUserText}
              pendingAttachments={intent.send?.attachments}
              pendingRequestId={intent.send?.request.request_id}
              showJumpButtons={settings.data?.session_jump_buttons !== false}
              virtualizeLongTranscripts={settings.data?.virtualize_transcript === true}
              endlessScroll={settings.data?.session_endless_scroll !== false}
              fadeText={settings.data?.fade_text_effect === true}
              eventTimestamps={settings.data?.transparent_stream_event_timestamps !== false}
              outline={outline}
            />
          </OpenFileContext>
        )}
        <div ref={dock} className={cn('composer-dock', hero && 'composer-dock--hero')}>
        {hero && <h2 className="composer-hero-title" id="emptyHeroTitle">{wsLabel ? m.empty_hero_title_workspace({ a0: wsLabel }) : m.empty_hero_title()}</h2>}
        <div className="composer-flyout">
          {sessionId && <ApprovalCards key={sessionId} sessionId={sessionId} pending={live?.approval ?? null} onResolved={(approvalId) => { dispatch({ type: 'clear_approval', sessionId, approvalId }) }} onDismissed={setDismissedApproval} />}
          {clarify && <ClarifyCard key={clarify.pending.clarify_id} clarify={clarify} />}
          {sessionId && vaultPrompt && <VaultPromptCard key={vaultPrompt.clarifyId} sessionId={sessionId} clarifyId={vaultPrompt.clarifyId} vault={vaultPrompt.vault} />}
          {connectCard && <ConnectCard key={connectCard.op_id} initial={connectCard} />}
          {terminalOpen && sessionId && <Suspense fallback={
            <TerminalPanelFrame workspace={workspace} status="loading" onClose={() => setTerminal('closed')}>
              <div className="composer-terminal-surface px-2 py-1" style={{ height: 260 }} />
            </TerminalPanelFrame>
          }><TerminalPanel key={JSON.stringify([sessionId, workspace])} sessionId={sessionId} workspace={workspace} onClose={() => setTerminal('closed')} onReopen={() => setTerminal('open')} collapsed={terminal === 'collapsed'} onCollapsedChange={(collapsed) => setTerminal(collapsed ? 'collapsed' : 'open')} /></Suspense>}
        </div>
        {(sessionId || canReference) && <SessionReferences key={bootstrap.profile?.name} profile={bootstrap.profile?.name ?? 'default'} selected={sessionId ? session?.source_references ?? [] : pending.source_references ?? []} {...(!sessionId ? { onChange: (source_references: AcceptedSourceReference[]) => setPending((p) => ({ ...p, source_references })) } : {})} />}
        <Composer
          liveStatusHidden={!!live?.approval && live.approval.approval_id !== dismissedApproval}
          sessionId={sessionId}
          session={composerSession}
          pendingChoices={sessionId ? undefined : shownChoices}
          newChatKey={sessionId ? undefined : draftKey}
          busy={!!live && !isTerminal(live.status)}
          streamId={live?.streamId ?? null}
          settings={settings.data}
          onEnsureSession={ensureSession}
          onLocalCommand={onLocalCommand}
          terminalOpen={terminalOpen}
          onToggleTerminal={canOpenTerminal ? onToggleTerminal : undefined}
          onModelChange={onModelChange}
          onWorkspaceChange={onWorkspaceChange}
          // The server refuses worktrees for a profile without local I/O (a remote terminal backend), so none is offered.
          onNewWorktreeChat={bootstrap.features.terminal_remote_backend ? undefined : onNewWorktreeChat}
          onRemoveWorktree={sessionId && shownSession?.worktree_branch ? onRemoveWorktree : undefined}
          onToolsetsChange={onToolsetsChange}
          onExecutionModeChange={onExecutionModeChange}
          onReasoningChange={setReasoning}
          reasoning={reasoning}
          reasoningLevels={reasoningLevels}
          reasoningSupported={reasoningSupported}
          speed={speed}
          yolo={yoloOn}
          onToggleYolo={onToggleYolo}
          queued={queued}
          locked={compressingSince !== null || operation !== null || session?.owner_attachment?.can_submit === false}
          onQueue={onQueue}
          onQueueChange={setQueued}
          onOwnerAction={onOwnerAction}
          clarify={clarify}
          notices={notices}
          talkTitle={title}
          talkWorkspace={wsLabel}
        />
        </div>
        </div>
        <span className="sr-only" aria-live="polite" id="a11yAnnouncer">{live?.status === 'done' ? m.done() : ''}</span>
      </div>
      {/* Always mounted beside main (its queries run only while open) so opening and closing animate and the edge tab is always there. */}
      {editDialog}{modelDialog}
      {session?.screen && <ScreenViewer open={screenOpen} onOpenChange={setScreenOpen} screen={session.screen} />}
      {sessionId && removingWorktree && <WorktreeRemoveDialog sessionId={sessionId} onClose={() => setRemovingWorktree(false)} />}
      {sessionId && handingOff && <HandoffDialog key={sessionId} sessionId={sessionId} onClose={() => setHandingOff(false)} />}
      {sessionId && <ChatSidePanel key={sessionId} sessionId={sessionId} workspace={workspace} todoState={session?.todo_state} open={sidePanelOpen} onToggle={toggleSidePanel} onClose={closeSidePanel} />}
    </>
  )
}

/**
 * TAL-2069: Undo only rewinds the chat, so the files the undone turns changed stay on disk; name them with a way to
 * Checkpoints. The toast outlives the chat it names, so its action opens that chat first (`openChat`), then its page.
 */
function showUndoChangedFiles(sessionId: string, files: string[], openChat: () => Promise<void>): void {
  if (!files.length) return
  const id = `undo-changed-files-${sessionId}`
  showRichToast({ id, title: m.undo_changed_files(), text: files.join(' · '), ttl: 10000, kind: 'info', dismissible: true,
    actions: [{ id: 'checkpoints', label: m.checkpoint_title(), style: 'default', onSelect: async () => { dismissToast(id); await openChat(); requestOpenCheckpoints({ sessionId }) } }] })
}
