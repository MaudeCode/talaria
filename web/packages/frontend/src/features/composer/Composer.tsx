import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react'
import { Mic, Square, ArrowUp, ListPlus, Layers, CornerUpRight, SkipForward, Send } from 'lucide-react'
import { m } from '../../paraglide/messages.js'
import * as api from '../../api/endpoints'
import type { ChatStartRequest, CommandDecision, QueuedMessage, Session, Settings, TtsFailureCondition } from '@maudecode/talaria-web-contracts'
import type { ExecutionMode, OwnerActionRequest } from '@maudecode/talaria-web-contracts'
import { adoptTurn, cancelTurn, getStreamContext, outcomeUnknown, reconnectDelay, reloadUncertainSend, retryPendingTurn, startTurn } from '../../stream/connection'
import { forgetOwnSteer, onReturnToComposer, rememberOwnSteer, returnToComposer } from './composerReturn'
import { dispatch, getTurnIntent, setTurnIntent, useTurnIntent } from '../../stream/store'
import { useBootstrap } from '../../app/bootstrap'
import { cn } from '../../ui/cn'
import { showToast } from '../toast/toast'
import { showErrorToast } from '../toast/errorToast'
import { appUrl } from '../../lib/appRoot'
import { readClipboardFiles } from '../../lib/clipboard'
import { AttachmentTray, pastedText, type PendingFile } from './Attachments'
import { AttachControl } from './AttachControl'
import { CommandPaletteList, useCommandPalette } from './CommandPalette'
import { useCommandDecision, type CommandSuggestion } from './commands'
import { ContextRing, QuotaChip, type ChatSpeed, type ContextFigures } from './chips'
import { ComposerControls, chatModelChoice, hideComposerControl, quotaChipShown } from './ComposerControls'
import { beginUpload, clearDraft, dropStagedFiles, finishUpload, moveStagedFiles, readLocalDraft, stagedFiles, useDraftPersistence, useServerDraft, useStagedFiles } from './useDraft'
import { createRecognition, dictationSupported, classifyDictationError, type DictationErrorKind } from '../voice/dictation'
import { dictateLive, liveDictationErrorKind, liveDictationSupported, type LiveDictationHandle } from '../voice/liveDictation'
import { useExecutionModesQuery, useTranscribeCapabilityQuery } from '../../app/queries'
import { setTheme } from '../../app/appearance'
import { ThemeSchema } from '../../schemas/persisted'
import type { Clarify } from '../chat/useClarify'
import { isImeEnter } from '../../lib/isImeEnter'
import { LiveStatusPill } from '../chat/LiveTurnView'
import { ComposerNotices, type ComposerNotice } from './ComposerNotices'
import { useBtw } from './useBtw'
import { useCommandOutput } from './useCommandOutput'
import { BackgroundWorkCard, delegationSummary, useBackgroundTasks, useStartBackground } from '../background/BackgroundWork'
import { BotDeliveriesCard, useBotDeliveries } from '../background/BotDeliveries'
import { beginFirstSend, endFirstSend, failFirstSend, getFirstSend, ownsFirstSend, useFirstSend } from '../chat/firstSend'
import { REST_MS, onComposerRestRequest, requestScroll } from '../chat/sendMotion'
import { MOTION_EASE, prefersReducedMotion } from '../../lib/motion'
import { randomHex, randomUuid } from '../../lib/randomHex'
import { QueueCard } from './QueueCard'
import { composerStateId, type QueueChange } from './queue'
import { stopSpeaking } from '../voice/tts'
import { claimTalk, endTalk, getTalkSession, sendThroughOwner, startTalk, talkSender, useTalk, type TalkDeps } from '../voice/talk'
import { createTalkMedia } from '../voice/talkMedia'
import { TalkButton, TalkFullScreen, TalkStrip, talkReplyText } from '../voice/TalkMode'
import { useLiveTurn } from '../../stream/store'
import { isTerminal } from '../../stream/reducer'
import { PHONE_QUERY } from '../../shell/useShellState'

export type BusyMode = 'steer' | 'queue' | 'interrupt'

/** Keyboard input only: Ctrl is the send chord on Windows/Linux when that setting is enabled. */
function effectiveBusyMode(mode: BusyMode, modifiers: { ctrlKey: boolean; altKey: boolean; shiftKey: boolean }, platform: string, sendKey: string): BusyMode {
  if (modifiers.altKey) return 'interrupt'
  const alternate = modifiers.ctrlKey && (sendKey !== 'ctrl+enter' || /mac/i.test(platform) || modifiers.shiftKey)
  return alternate ? mode === 'queue' ? 'steer' : 'queue' : mode
}
/** TAL-2284: the keys for the default busy send, the Ctrl alternate and Alt's interrupt, as `onKeyDown` and `effectiveBusyMode` read them. */
function busyChords(platform: string, sendKey: string) {
  const mac = /mac/i.test(platform)
  const ctrlSend = sendKey === 'ctrl+enter'
  if (mac) return { send: ctrlSend ? '⌘Enter' : 'Enter', alternate: '⌃Enter', interrupt: ctrlSend ? '⌥⌘Enter' : '⌥Enter' }
  return { send: ctrlSend ? 'Ctrl+Enter' : 'Enter', alternate: ctrlSend ? 'Ctrl+Shift+Enter' : 'Ctrl+Enter', interrupt: ctrlSend ? 'Ctrl+Alt+Enter' : 'Alt+Enter' }
}
/** The tray's own file behind each queued attachment, so a refused message brings back the file and not just its name. */
const queuedFiles = new WeakMap<QueuedMessage['attachments'][number], PendingFile>()

/** TAL-2155: moves this chat's draft text and staged files to the composer of another chat, which adopts them. */
export interface DraftHandover { handTo: (sessionId: string) => void }

export interface ComposerProps {
  room?: RoomComposerProps['room']
  sessionId: string | null
  session: Session | null
  /** Choices made on the unsaved chat, shown by the chips until the session exists. */
  pendingChoices?: { model?: string; model_provider?: string | null; workspace?: string; enabled_toolsets?: string[] | null; execution_mode?: ExecutionMode } | undefined
  busy: boolean
  streamId: string | null
  settings: Settings | undefined
  /** Creates the unsaved chat's session; `onCreated` hears its id before the route changes to it. */
  onEnsureSession: (onCreated?: (sessionId: string) => void) => Promise<Session>
  onLocalCommand: (name: string, args: string, draft?: DraftHandover) => Promise<boolean | 'refused'>
  terminalOpen: boolean
  /** Absent for a session without owner authority: the host terminal is owner-only (TAL-2201). */
  onToggleTerminal?: (() => void) | undefined
  onModelChange: (model: string, provider: string | null) => void
  onWorkspaceChange: (path: string, draft?: DraftHandover) => void
  onNewWorktreeChat?: ((workspace: string | undefined) => void) | undefined
  onRemoveWorktree?: (() => void) | undefined
  onToolsetsChange: (toolsets: string[] | null) => void
  /** TAL-1040: the unsaved chat's execution mode; a started chat shows the server's frozen mode instead. */
  onExecutionModeChange?: (mode: ExecutionMode) => void
  onReasoningChange: (level: string | null) => void
  reasoningLevels?: string[] | undefined
  /** False when the model has neither an effort ladder nor a thinking toggle; the chip is hidden, as legacy did. */
  reasoningSupported?: boolean | undefined
  reasoning: string | null
  /** TAL-1423: the chat's speed as the server offers it; absent hides the speed section (no tiers, an owner chat, an older server). */
  speed?: ChatSpeed | undefined
  yolo: boolean
  onToggleYolo: () => void
  queued: QueuedMessage[]
  /** Resolves with whether the server took the message. */
  onQueue: (entry: QueuedMessage) => Promise<boolean>
  onQueueChange: (change: QueueChange) => void
  onOwnerAction?: (request: OwnerActionRequest) => Promise<void>
  /** Sending is disabled (e.g. while a manual compression job runs). */
  locked?: boolean | undefined
  /** A pending clarification: the box becomes its answer input and the chat draft and attachments wait untouched. */
  clarify?: Clarify | null | undefined
  /** Status chips from outside the composer (connection and runtime state); they follow the running turn's chip. */
  notices?: ComposerNotice[] | undefined
  /** An approval card holds the chip's place above the composer (TAL-1783). */
  liveStatusHidden?: boolean | undefined
  /** TAL-2855: Talk mode's full-screen title and workspace line, as the chat header shows them. */
  talkTitle?: string | undefined
  talkWorkspace?: string | null | undefined
  /** TAL-2922: the unsaved chat's profile and project; text it was classifying when it closed comes back to it here. */
  newChatKey?: string | undefined
}

interface RoomComposerProps {
  settings: Settings | undefined
  notices?: ComposerProps['notices']
  room: {
    identity: string
    name: string
    maxUploadBytes: number
    maxAttachments: number
    canSend: boolean
    onSend: (text: string, files: PendingFile[]) => Promise<boolean>
    onUpload: (file: File) => Promise<NonNullable<PendingFile['groupAttachment']>>
  }
}

const EMPTY_NOTICES: ComposerNotice[] = []
const EMPTY_TASKS: NonNullable<ReturnType<typeof useBackgroundTasks>['data']>['tasks'] = []
const EMPTY_ADMISSIONS: NonNullable<Session['owner_attachment']>['admissions'] = []
const EMPTY_DELIVERIES: NonNullable<ReturnType<typeof useBotDeliveries>['data']> = []
/** Phone-width viewport: the footer runs the icon/burger stage and collapses when idle (legacy _isPhoneWidthViewport). */
function usePhone(): boolean {
  // oxlint-disable-next-line typescript/prefer-optional-chain -- `window?.` would throw where `window` is undeclared.
  const [phone, setPhone] = useState(() => typeof window !== 'undefined' && window.matchMedia(PHONE_QUERY).matches)
  useEffect(() => {
    const mq = window.matchMedia(PHONE_QUERY)
    const on = () => setPhone(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return phone
}

/**
 * TAL-3608: posts a steer again under the same `steer_id`, which the server delivers once, until it accepts or refuses it.
 * A lost response, a 5xx or a proxy's answer says nothing about delivery, on a repeat either; only a refusal rejects.
 */
async function deliverSteer(body: Parameters<typeof api.steerChat>[0], current: () => boolean) {
  for (let attempt = 0; ; attempt++) {
    try { return await api.steerChat(body) } catch (error) {
      if (!outcomeUnknown(error)) throw error
      await new Promise((resolve) => { window.setTimeout(resolve, reconnectDelay(attempt)) })
      if (!current()) throw error
    }
  }
}

/** What a turn posts besides its text: its own `request_id`, the session's model and workspace, and the active profile. */
export function turnRequest(target: Session, profile: string): Pick<ChatStartRequest, 'model' | 'model_provider' | 'workspace'> & { profile: string; request_id: string } {
  const request_id = randomUuid()
  if (target.owner_attachment) return { profile, request_id }
  return { request_id, model: target.model ?? undefined, model_provider: target.model_provider ?? undefined, workspace: target.workspace, profile }
}

/**
 * Whether a one-line draft would soft-wrap in the box. Measured once per rest request with a canvas, never per
 * keystroke (UIUX guide, Composer sizing): a draft that wraps is multi-line and keeps the composer expanded.
 */
function draftWraps(el: HTMLTextAreaElement, text: string): boolean {
  if (!text) return false
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) return false
  const style = getComputedStyle(el)
  ctx.font = style.font
  return ctx.measureText(text).width > el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
}

interface DraftCursor { start: number; end: number; direction: 'forward' | 'backward' | 'none' }
/** The draft's cursor: the last one this session's box reported, since a browser selection elsewhere resets an inactive textarea. */
const draftCursor = (el: HTMLTextAreaElement, last: { sessionId: string | null; cursor: DraftCursor } | null, sessionId: string | null): DraftCursor =>
  last?.sessionId === sessionId ? last.cursor : { start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection }

function fileKey(f: File): string {
  return `${f.name}:${f.size}:${f.lastModified}`
}

/**
 * The composer: textarea with send-key preference, attachments (click, drop,
 * paste), slash commands, busy modes (steer / queue / interrupt), dictation,
 * and the model, reasoning, toolsets, workspace and profile chips.
 */
/**
 * Draft and files handed from the empty chat's composer to the one mounted for the session it just created, and only
 * that one: `sessionId` is set once the session exists. The draft is read at adoption, so text typed or pasted while
 * the session is created comes along too.
 */
let handoff: { draft: { readonly current: string }; files: File[]; sessionId: string | null } | null = null
/** Hands the hand-off to the composer of its session once. Kept outside the component: the React Compiler inlines a local alias of module state. */
function takeHandoff(sessionId: string) {
  const h = handoff
  if (h?.sessionId !== sessionId) return null
  handoff = null
  return h
}

const unusedChatControl = () => undefined
export function Composer(input: ComposerProps | RoomComposerProps) {
  const props: ComposerProps = 'onEnsureSession' in input ? input : { ...input, sessionId: null, session: null, busy: false, streamId: null,
    onEnsureSession: () => Promise.reject(new Error('Discussion is not a chat')), onLocalCommand: () => Promise.resolve(false),
    terminalOpen: false, onToggleTerminal: unusedChatControl, onModelChange: unusedChatControl, onWorkspaceChange: unusedChatControl, onToolsetsChange: unusedChatControl,
    onReasoningChange: unusedChatControl, reasoning: null, yolo: false, onToggleYolo: unusedChatControl, queued: [], onQueue: () => Promise.resolve(false), onQueueChange: unusedChatControl,
    locked: !input.room.canSend }
  const { sessionId, session, busy, streamId, settings, onEnsureSession, onLocalCommand, terminalOpen, onToggleTerminal, onModelChange, onWorkspaceChange, onNewWorktreeChat, onRemoveWorktree, onToolsetsChange, onExecutionModeChange, onReasoningChange, reasoning, reasoningLevels, reasoningSupported = true, speed, pendingChoices, locked = false, yolo, onToggleYolo, queued, onQueue, onQueueChange, clarify, notices = EMPTY_NOTICES, liveStatusHidden = false, talkTitle, talkWorkspace, newChatKey } = props
  const bootstrap = useBootstrap()
  const launchBackground = useStartBackground()
  const room = props.room
  const localStateId = room ? `group:${room.identity}` : composerStateId(session)
  const [text, setText] = useState(() => (localStateId ? readLocalDraft(localStateId) : ''))
  const [draftIdentity, setDraftIdentity] = useState(localStateId)
  // Staged files belong to the composer identity, so leaving a chat and coming back restores them (TAL-1074). Before the
  // identity is known they wait under the selected session's id; the empty chat's tray ends with this composer.
  const [unsavedTray] = useState(() => `unsaved:${randomHex()}`)
  const trayId = localStateId ?? (sessionId ? `session:${sessionId}` : unsavedTray)
  // Returned text reaches a chat's composer by its id; the unsaved chat's, by its profile and project.
  const returnId = sessionId ?? (!room && newChatKey !== undefined ? `new:${newChatKey}` : null)
  const [files, setFiles] = useStagedFiles(trayId, sessionId)
  useLayoutEffect(() => {
    if (!sessionId || !localStateId) return
    const duplicates = moveStagedFiles(`session:${sessionId}`, localStateId)
    if (duplicates.length) void api.rollbackUpload(sessionId, duplicates).catch(() => undefined)
  }, [sessionId, localStateId])
  useEffect(() => () => dropStagedFiles(unsavedTray), [unsavedTray])
  const intent = useTurnIntent(sessionId)
  const sending = !!intent.send
  const submitting = useRef(false)
  const roomCanSend = room?.canSend
  useEffect(() => { if (roomCanSend) submitting.current = false }, [roomCanSend])
  const [dictating, setDictating] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [configOpen, setConfigOpen] = useState(false)
  const [focusWithin, setFocusWithin] = useState(false)
  // TAL-698: focus on the card unfolds a phone's empty composer. "Within" is then the composer's React tree: the card,
  // the strip under it and the menus a strip chip portals out. A focus that lands outside it folds the composer. A tap that starts inside defers a blur to nowhere
  // (iOS does not focus a tapped button) until the tap has run. The dock's flyouts share its geometry, so a press
  // there also defers folding until release: moving a button during focus transfer can swallow the click.
  const focusedHere = useRef(false)
  const pressedHere = useRef(false)
  const blurDeferred = useRef(false)
  const wrapper = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const arm = () => { focusedHere.current = false }
    const press = (event: PointerEvent) => {
      const dock = wrapper.current?.closest('.composer-dock')
      if (event.target instanceof Node && dock?.contains(event.target)) pressedHere.current = true
    }
    const leave = () => {
      if (focusedHere.current) return
      if (pressedHere.current) blurDeferred.current = true
      else setFocusWithin(false)
    }
    const release = () => {
      pressedHere.current = false
      setTimeout(() => {
        if (!blurDeferred.current) return
        blurDeferred.current = false
        if (!wrapper.current?.querySelector('[aria-expanded="true"]')) setFocusWithin(false)
      })
    }
    document.addEventListener('focusin', arm, true)
    document.addEventListener('focusin', leave)
    window.addEventListener('pointerdown', press, true)
    window.addEventListener('click', release, true)
    window.addEventListener('pointercancel', release, true)
    return () => {
      document.removeEventListener('focusin', arm, true)
      document.removeEventListener('focusin', leave)
      window.removeEventListener('pointerdown', press, true)
      window.removeEventListener('click', release, true)
      window.removeEventListener('pointercancel', release, true)
    }
  }, [])
  const [stage, setStage] = useState<'full' | 'icons' | 'burger'>('full')
  const footer = useRef<HTMLDivElement>(null)
  const nativeOwner = session?.owner_attachment?.state === 'attached'
  // An unsaved chat in a chosen mode attaches only where the server's mode list says so (TAL-1040); unknown is no.
  const pendingMode = session ? undefined : pendingChoices?.execution_mode
  const modes = useExecutionModesQuery(pendingMode !== undefined)
  const attachmentsSupported = session ? session.owner_attachment?.can_attach !== false
    : pendingMode === undefined || modes.data?.modes.find((option) => option.mode === pendingMode)?.can_attach === true
  // TAL-1344: an owner chat takes only the image kinds its server lists; a long paste stays text there.
  const attachmentKinds = session?.owner_attachment?.attachment_mimes
  const readOnly = !!session?.read_only && !nativeOwner
  // Resize covers space taken by the right-hand actions. Observe content only in the left group whose chips we
  // measure: typing can swap Talk for Send at the same width without changing the fit (TAL-278).
  useLayoutEffect(() => {
    const f = footer.current
    const left = f?.querySelector<HTMLElement>('.composer-left')
    if (!f || !left) return
    const fitFooter = () => {
      if (!left.clientWidth) return
      // Sum in-flow children since scrollWidth also counts the tooltip pseudo-elements.
      const overflows = () => {
        const kids = Array.from(left.children).filter((e) => getComputedStyle(e).position !== 'absolute')
        const gap = parseFloat(getComputedStyle(left).columnGap) || 0
        const need = kids.reduce((sum, e) => sum + e.getBoundingClientRect().width, 0) + gap * Math.max(0, kids.length - 1)
        return need > left.clientWidth + 1
      }
      f.classList.remove('cf-icons', 'cf-burger')
      let next: 'full' | 'icons' | 'burger' = 'full'
      if (window.matchMedia(PHONE_QUERY).matches) next = 'burger'
      else if (overflows()) { f.classList.add('cf-icons'); next = 'icons'; if (overflows()) next = 'burger' }
      // Restore the classes here since React only re-renders if the stage changes.
      f.classList.toggle('cf-icons', next !== 'full')
      f.classList.toggle('cf-burger', next === 'burger')
      setStage(next)
    }
    fitFooter()
    const ro = new ResizeObserver(fitFooter)
    ro.observe(f)
    ro.observe(left)
    const mo = new MutationObserver(fitFooter)
    mo.observe(left, { childList: true, subtree: true, characterData: true })
    return () => { ro.disconnect(); mo.disconnect() }
  }, [readOnly, room])
  const phone = usePhone()
  const box = useRef<HTMLDivElement>(null)
  // The overflow panel closes on any pointer-down outside the composer box. TAL-1131: a press in a menu the panel opened
  // is inside: React bubbles it through the portal to the box, which marks it before this document listener runs.
  const pressedInBox = useRef(false)
  useEffect(() => {
    if (!configOpen) return
    pressedInBox.current = false
    const on = () => { if (!pressedInBox.current) setConfigOpen(false); pressedInBox.current = false }
    document.addEventListener('pointerdown', on)
    return () => document.removeEventListener('pointerdown', on)
  }, [configOpen])
  const textarea = useRef<HTMLTextAreaElement>(null)
  const recognition = useRef<ReturnType<typeof createRecognition>>(null)
  // TAL-802: the server's live stream when it reports `streaming`; the browser recognizer otherwise.
  const liveDictation = useRef<LiveDictationHandle | null>(null)
  const transcribe = useTranscribeCapabilityQuery().data
  const liveOffered = !!transcribe?.streaming && liveDictationSupported()
  const dictationOwner = useRef<{ edited: boolean } | null>(null)
  const dropDictation = () => {
    dictationOwner.current = null
    liveDictation.current?.cancel()
    liveDictation.current = null
    const r = recognition.current
    recognition.current = null
    if (r) { r.onresult = null; r.onerror = null; r.onend = null; r.stop() }
  }
  // Clarification answers and inserted quotes retire the previous draft's microphone callbacks.
  const answering = !!clarify
  if (answering && dictating) setDictating(false)
  useEffect(() => { if (answering) dropDictation() }, [answering, dropDictation])
  useEffect(() => dropDictation, [dropDictation])
  const busyMode: BusyMode = (settings?.default_message_mode as BusyMode | undefined) ?? 'steer'
  const sendKey = settings?.send_key ?? 'enter'
  const [platform] = useState(() => (navigator as Navigator & { userAgentData?: { platform: string } }).userAgentData?.platform ?? navigator.platform)
  const [modifiers, setModifiers] = useState({ ctrlKey: false, altKey: false, shiftKey: false })
  const resetModifiers = () => setModifiers((held) => held.ctrlKey || held.altKey || held.shiftKey ? { ctrlKey: false, altKey: false, shiftKey: false } : held)
  const trackModifiers = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const { ctrlKey, altKey, shiftKey } = event
    setModifiers((held) => held.ctrlKey === ctrlKey && held.altKey === altKey && held.shiftKey === shiftKey ? held : { ctrlKey, altKey, shiftKey })
  }
  useEffect(() => {
    window.addEventListener('blur', resetModifiers)
    return () => window.removeEventListener('blur', resetModifiers)
  }, [])
  const effectiveMode = effectiveBusyMode(busyMode, modifiers, platform, sendKey)
  // While a clarification is pending the box edits its answer; the chat draft keeps its own state.
  const [answerDraft, setAnswerDraft] = useState({ key: '', text: '' })
  const answerKey = clarify ? JSON.stringify([sessionId, clarify.pending.clarify_id, clarify.step.qid, clarify.inputRevision]) : ''
  const value = clarify ? (answerDraft.key === answerKey ? answerDraft.text : '') : text
  const setValue = (next: string) => {
    if (!clarify) {
      if (dictationOwner.current) dictationOwner.current.edited = true
      setText(next)
      return
    }
    setAnswerDraft({ key: answerKey, text: next })
    if (next.trim()) clarify.clearSelection()
  }
  const canAnswer = !!value.trim() || !!clarify?.selected.length
  // TAL-1342: where the caret sits in the draft, so an owner chat's path completion reads and replaces the word before it.
  // Kept per chat: another chat's draft starts with its caret at the end. A clarification answer never moves it.
  const [caretAt, setCaretAt] = useState<{ sessionId: string | null; at: number } | null>(null)
  const caret = caretAt?.sessionId === sessionId ? caretAt.at : null
  const setCaret = (at: number) => { if (!clarify) setCaretAt({ sessionId, at }) }
  const before = text.slice(0, caret ?? text.length)
  const palette = useCommandPalette(clarify || room ? '' : text, sessionId, nativeOwner && sessionId && !clarify && !room ? { sessionId, before } : null)
  const paletteList = useRef<HTMLUListElement>(null)
  const pressedInPalette = useRef(false)
  const dismissPalette = useRef(palette.dismiss)
  useLayoutEffect(() => { dismissPalette.current = palette.dismiss })
  // TAL-3098: when the suggestion list stays open after `#msg` blurs (e.g. dragging its scrollbar), dismiss on any
  // outside press or focus transfer; clear the press flag on release so a later keyboard blur still dismisses.
  useEffect(() => {
    if (!palette.open) { pressedInPalette.current = false; return }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null
      if (target && (textarea.current?.contains(target) || paletteList.current?.contains(target))) return
      pressedInPalette.current = false
      if (document.activeElement !== textarea.current) dismissPalette.current()
    }
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target instanceof Node ? event.target : null
      if (target && (textarea.current?.contains(target) || paletteList.current?.contains(target))) return
      dismissPalette.current()
    }
    const release = () => { pressedInPalette.current = false }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('focusin', onFocusIn)
    window.addEventListener('pointerup', release, true)
    window.addEventListener('mouseup', release, true)
    window.addEventListener('pointercancel', release, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('focusin', onFocusIn)
      window.removeEventListener('pointerup', release, true)
      window.removeEventListener('mouseup', release, true)
      window.removeEventListener('pointercancel', release, true)
    }
  }, [palette.open])
  // A newly resolved identity first adopts its text. Persisting the previous render would erase
  // the loaded draft or copy another owner's text; the identity state also preserves early typing.
  useDraftPersistence(draftIdentity === localStateId ? localStateId : null, text, !room && !session?.owner_attachment)
  useServerDraft(session && !session.owner_attachment ? sessionId : null, setText)

  // T3 Code's resting composer: a hand scroll of an overflowing transcript flattens the card to one row until the next
  // composer interaction. Losing focus never rests it. A request is decided when it arrives and never left pending, so
  // closing a menu later cannot flatten the card without a new scroll.
  const [restRequested, setRestRequested] = useState(false)
  const restBlocked = useRef<() => boolean>(() => true)
  useEffect(() => onComposerRestRequest(() => { if (!restBlocked.current()) setRestRequested(true) }), [])
  const wake = () => { if (restRequested) setRestRequested(false) }

  // Session change loads the next identity's draft, unless this session's composer just adopted a hand-off (below); the
  // guard also keeps StrictMode's effect replay from wiping the adopted text.
  const adopted = useRef<string | null>(null)
  const previousIdentity = useRef({ sessionId, localStateId })
  useEffect(() => {
    const previous = previousIdentity.current
    previousIdentity.current = { sessionId, localStateId }
    const changedIdentity = previous.sessionId !== sessionId || previous.localStateId !== localStateId
    const adoptedIdentity = !!localStateId && adopted.current === localStateId
    const loadedIdentity = previous.sessionId === sessionId && previous.localStateId === null && localStateId !== null
    if (changedIdentity) {
      setDraftIdentity(localStateId)
      if (!adoptedIdentity) {
        setText((current) => loadedIdentity && current.trim() ? current : localStateId ? readLocalDraft(localStateId) : '')
        setRestRequested(false)
      }
    }
  }, [sessionId, localStateId])
  // An identity that cannot attach drops its staged files and rolls back their receipts.
  useEffect(() => {
    if (attachmentsSupported || files.length === 0) return
    const receipts = [...new Set(files.flatMap((file) => file.upload?.rollback_token ? [file.upload.rollback_token] : []))]
    if (sessionId && receipts.length) void api.rollbackUpload(sessionId, receipts).catch(() => undefined)
    setFiles([])
  }, [attachmentsSupported, files, sessionId, setFiles])

  // Autosize.
  useEffect(() => {
    const el = textarea.current
    if (!el) return
    // Native sizing where supported (upstream #6760); otherwise measure. An empty composer keeps its resting
    // height rather than the placeholder's wrapped height.
    if (!value || (typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content'))) { el.style.height = ''; return }
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`
  }, [value])

  const draft = useRef(text)
  useLayoutEffect(() => { draft.current = text })
  const staged = useRef(files)
  useLayoutEffect(() => { staged.current = files })
  const maxBytes = room?.maxUploadBytes ?? bootstrap.max_upload_bytes
  const upload = (key: string, file: File) => {
    // The result lands on the tray that holds the chip now, shown or not; a chat chip that is gone rolls its receipt back.
    if (room) {
      const attempt = beginUpload(trayId, key)
      void room.onUpload(file).then((receipt) => { finishUpload(key, attempt, { status: 'done', groupAttachment: receipt }) },
        (error: unknown) => { finishUpload(key, attempt, { status: 'error', error: error instanceof Error ? error.message : String(error) }) })
      return
    }
    if (!sessionId) return
    const scope = getStreamContext()
    const attempt = beginUpload(trayId, key)
    void api.uploadFile(sessionId, file).then(
      (receipt) => {
        if (scope !== getStreamContext()) return
        if (!finishUpload(key, attempt, { status: 'done', upload: receipt }) && receipt.rollback_token) void api.rollbackUpload(sessionId, [receipt.rollback_token]).catch(() => undefined)
      },
      (e: unknown) => {
        if (scope !== getStreamContext()) return
        if (finishUpload(key, attempt, { status: 'error', error: e instanceof Error ? e.message : String(e) })) showToast(m.composer_upload_failed({ name: file.name }), 4000, 'error')
      },
    )
  }
  const addFiles = (incoming: FileList | File[]) => {
    if (!attachmentsSupported) { if (incoming.length) showToast(m.owner_no_attachments(), 4000, 'error'); return }
    // One chip and one upload per file, however often it is picked, pasted or handed off.
    const list = Array.from(incoming).filter((file, i, all) => all.findIndex((f) => fileKey(f) === fileKey(file)) === i)
    if (list.length === 0) return
    if (room && files.length + list.filter((file) => !files.some((f) => f.key === fileKey(file))).length > room.maxAttachments) {
      showToast(m.group_attachment_limit({ n: room.maxAttachments }), 4000, 'error')
      return
    }
    const pending = list.map((file): PendingFile => ({ key: fileKey(file), file, status: 'uploading' }))
    const add = (rows: PendingFile[]) => setFiles((prev) => [...prev, ...rows.filter((r) => !prev.some((p) => p.key === r.key))])
    // Attaching to the empty chat: the index route and the session route mount separate composers, so the navigation
    // that lazy session creation causes would drop this state. Hand the draft and files to the composer that mounts
    // for the new session; it runs the uploads. A selected session uploads by its id, loaded or not, so attaching
    // while its transcript loads never creates another session.
    if (!sessionId && !room) {
      add(pending)
      // One session per hand-off: files attached while it is created join it.
      if (handoff) { const h = handoff; h.files.push(...list.filter((file) => !h.files.some((f) => fileKey(f) === fileKey(file)))); return }
      const h = { draft, files: list, sessionId: null as string | null }
      handoff = h
      void onEnsureSession((id) => { h.sessionId = id }).catch((e: unknown) => {
        const error = e instanceof Error ? e.message : String(e)
        if (handoff === h) handoff = null
        setFiles((prev) => prev.map((p) => (p.status === 'uploading' ? { ...p, status: 'error', error } : p)))
        showToast(error, 4000, 'error')
      })
      return
    }
    const fresh = pending.filter((p) => {
      if (files.some((f) => f.key === p.key)) return false
      if (p.file.size <= maxBytes) return true
      showToast(m.composer_too_large({ name: p.file.name, max: Math.round(maxBytes / 1024 / 1024) }), 4000, 'error')
      return false
    })
    add(fresh)
    for (const p of fresh) upload(p.key, p.file)
  }

  // Adopt a hand-off from the empty chat's composer (see addFiles). Runs after the session-change reset above.
  useEffect(() => {
    const h = sessionId ? takeHandoff(sessionId) : null
    if (!sessionId || !h) return
    adopted.current = sessionId
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time adoption of module state left by the composer that unmounted
    setText(h.draft.current)
    addFiles(h.files)
  }, [sessionId, addFiles])

  // A first send that failed hands its text back to the composer now mounted for it (sendMotion.ts).
  const firstSend = useFirstSend()
  useEffect(() => {
    if (!firstSend?.failed || !ownsFirstSend(firstSend, sessionId)) return
    if (getFirstSend() !== firstSend) return
    endFirstSend()
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time hand-back from the first-send store
    setText((current) => current.trim() ? `${current}\n\n${firstSend.text}` : firstSend.text)
  }, [firstSend, sessionId])

  // A refused send restores its exact submitted tray once, even after navigating away and back.
  useEffect(() => {
    const sent = intent.send
    if (!sessionId || !sent?.error || sent.uncertain || !sent.files || getTurnIntent(sessionId).send !== sent) return
    setTurnIntent(sessionId, { ...getTurnIntent(sessionId), send: undefined })
    const dropped = sent.files.flatMap((file) => file.upload?.rollback_token && files.some((current) => current.key === file.key && current.upload?.rollback_token !== file.upload?.rollback_token) ? [file.upload.rollback_token] : [])
    if (dropped.length) void api.rollbackUpload(sessionId, dropped).catch(() => undefined)
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time recovery from the external send store, including remounts
    setText((current) => current.trim() ? `${current}\n\n${sent.text}` : sent.text)
    const restored = sent.files
    setFiles((current) => [...current, ...restored.filter((file) => !current.some((f) => f.key === file.key))])
  }, [intent.send, sessionId, files, setFiles])

  // TAL-2155: read when the answer arrives, so text typed meanwhile moves too; the new chat's composer re-uploads the
  // files (see the hand-off adoption below), so this chat's receipts are rolled back.
  const handover: DraftHandover = { handTo: (next) => {
    const moved = staged.current.map((f) => f.file)
    if (!draft.current && !moved.length) return
    handoff = { draft: { current: draft.current }, files: moved, sessionId: next }
    const receipts = staged.current.flatMap((f) => f.upload?.rollback_token ? [f.upload.rollback_token] : [])
    if (sessionId && receipts.length) void api.rollbackUpload(sessionId, receipts).catch(() => undefined)
    setText('')
    setFiles([])
    if (localStateId) clearDraft(localStateId, !session?.owner_attachment)
  } }
  const removeFile = (key: string) => {
    const f = files.find((p) => p.key === key)
    setFiles((prev) => prev.filter((p) => p.key !== key))
    // Removed before the new chat exists: the file must not ride the hand-off into it.
    if (handoff) handoff.files = handoff.files.filter((file) => fileKey(file) !== key)
    if (f?.upload?.rollback_token && sessionId) void api.rollbackUpload(sessionId, [f.upload.rollback_token]).catch(() => undefined)
  }
  // A failed upload runs again; without a session yet, the file goes back through the hand-off.
  const retryFile = (key: string) => {
    const f = files.find((p) => p.key === key)
    if (!f) return
    if (!sessionId) { setFiles((prev) => prev.filter((p) => p.key !== key)); addFiles([f.file]); return }
    setFiles((prev) => prev.map((p) => (p.key === key ? { ...p, status: 'uploading', error: undefined } : p)))
    upload(key, f.file)
  }

  // Steer: deliver mid-run, shown in the turn as a pending user message. The box empties at once like any send (TAL-743);
  // a steer the server did not accept returns after whatever was typed meanwhile.
  const trySteer = async (text: string): Promise<void> => {
    if (!sessionId) return
    const scope = getStreamContext()
    const steerId = `steer-${randomHex()}`
    // TAL-425: shown as sending until the server reports it; a Stop that withdraws it gives the text back to this tab.
    dispatch({ type: 'steer_sending', sessionId, steerId, text })
    rememberOwnSteer(steerId)
    setText('')
    try {
      const r = await deliverSteer({ session_id: sessionId, text, steer_id: steerId }, () => scope === getStreamContext())
      if (scope !== getStreamContext()) return
      // TAL-460: sent during a background turn, the message became the user's own turn; follow it like a send.
      if (r.started_turn) { adoptTurn(sessionId, text, r.started_turn, steerId); return }
      if (r.accepted) return
      showToast(r.fallback === 'gateway_steer_queued' ? m.steer_leftover_queued() : m.busy_steer_fallback(), 2500)
    } catch (e) {
      if (scope !== getStreamContext()) return
      showErrorToast(e)
    }
    dispatch({ type: 'steer_refused', sessionId, steerId })
    // A Stop that withdrew it while the request was in flight already gave the text back.
    if (forgetOwnSteer(steerId)) returnToComposer(sessionId, text)
  }

  /** Queues `text` with the staged files and empties the box. */
  const queueDraft = (text: string, interrupt = false) => {
    const id = randomUuid()
    for (const f of files) if (f.upload) queuedFiles.set(f.upload, f)
    const accepted = onQueue({ id, request_id: id, text, interrupt, attachments: files.flatMap((f) => (f.status === 'done' && f.upload ? [f.upload] : [])) })
    setText('')
    setFiles([])
    return accepted
  }

  const quoteCursor = useRef<DraftCursor | null>(null)
  const lastCursor = useRef<{ sessionId: string | null; cursor: DraftCursor } | null>(null)
  useLayoutEffect(() => {
    const cursor = quoteCursor.current
    if (!cursor) return
    quoteCursor.current = null
    textarea.current?.focus({ preventScroll: true })
    textarea.current?.setSelectionRange(cursor.start, cursor.end, cursor.direction)
  }, [text])

  // Returned turns keep their existing behavior; selection quotes preserve the exact draft and cursor.
  useLayoutEffect(() => {
    if (!returnId) return
    const scope = getStreamContext()
    return onReturnToComposer(returnId, (returned, kind, attachments) => {
      if (kind === 'quote') {
        const el = textarea.current
        if (!el || !sessionId || readOnly || clarify || draftIdentity !== localStateId || scope !== getStreamContext()) return
        dropDictation()
        setDictating(false)
        quoteCursor.current = draftCursor(el, lastCursor.current, sessionId)
        setText((prev) => `${prev}${prev ? '\n\n' : ''}${returned}`)
      } else {
        setText((prev) => (prev.trim() ? `${prev.replace(/\s+$/, '')}\n\n${returned}` : returned))
        if (attachments?.length && sessionId) {
          const restored: PendingFile[] = attachments.flatMap((sent) => {
            const staged = queuedFiles.get(sent)
            if (staged) return [staged]
            const { path, rollback_token: _receipt, ...attachment } = sent
            if (!path) return []
            const filename = attachment.filename ?? attachment.name ?? path
            const mime = attachment.mime ?? 'application/octet-stream'
            return [{
              key: randomHex(),
              status: 'done',
              file: new File([], filename, { type: mime }),
              upload: { ...attachment, path, filename, mime, size: attachment.size ?? 0 },
              previewUrl: appUrl(api.rawFileUrl(sessionId, path)).href,
            }]
          })
          setFiles((previous) => [...previous, ...restored])
        }
        textarea.current?.focus()
      }
    })
  }, [returnId, sessionId, readOnly, clarify, draftIdentity, localStateId, dropDictation, setFiles])

  // TAL-1915: a long paste's chip gives its text back at the cursor; the remove path rolls its upload back.
  const editPaste = (key: string) => {
    const f = files.find((p) => p.key === key)
    const pasted = f && pastedText.get(f.file)
    const el = textarea.current
    if (pasted === undefined || !el) return
    // A dictation still running writes from the draft it started with, which would erase the text.
    dropDictation()
    setDictating(false)
    const { start, end } = draftCursor(el, lastCursor.current, sessionId)
    const caret = start + pasted.length
    quoteCursor.current = { start: caret, end: caret, direction: 'none' }
    setText((current) => `${current.slice(0, start)}${pasted}${current.slice(end)}`)
    removeFile(key)
  }

  const { ask: askBtw, notice: btwNotice } = useBtw(sessionId)
  const { run: runCommand, notice: commandNotice } = useCommandOutput(sessionId)
  const commandDecision = useCommandDecision(text, sessionId, !room && !readOnly)

  // TAL-3086: why Talk mode now speaks in the browser voice, once per condition.
  const talkVoiceNotice = (condition: TtsFailureCondition) => { showToast(condition === 'tts_quota_exceeded' ? m.talk_voice_quota() : condition === 'tts_auth_failed' ? m.talk_voice_auth() : m.talk_voice_failed(), 6000) }
  const dictationError = (kind: DictationErrorKind, detail: string) => { showToast(kind === 'denied' ? m.mic_denied() : kind === 'no_speech' ? m.mic_no_speech() : kind === 'network' ? m.mic_network() : m.mic_error() + detail, 3000, 'error') }

  // TAL-2855: Talk mode. Offered where the microphone button is (live dictation or browser recognition), hidden by
  // `hide_composer_voice_mode`. The session outlives this composer only into the new chat its first spoken send creates.
  const talk = useTalk()
  const talkStarted = talk !== null
  const talkSession = talk?.sessionId
  // Talk timing arrives with the settings (TAL-3028), so Talk is offered once they carry it.
  const talkOffered = Boolean(settings?.talk) && !room && !hideComposerControl(settings, answering, 'hide_composer_voice_mode') && (liveOffered || dictationSupported())
  const ownTalk = talk?.sessionId === sessionId ? talk : null
  const talkOwned = ownTalk !== null
  useEffect(() => claimTalk(sessionId), [sessionId, talkStarted, talkSession])
  // First send from the unsaved chat, typed or spoken: the hero gives way and the text shows as the pending user row at
  // once, before the session or the turn exists. The index view unmounts mid-send, so a failure returns the text through
  // the store. Null when the chat context changed underneath; a failure shows its error and rejects.
  const sendFirst = async (value: string, request: { voice_turn?: true } = {}, onSession?: (id: string) => void) => {
    const scope = getStreamContext()
    beginFirstSend(value)
    try {
      const target = await onEnsureSession()
      if (scope !== getStreamContext()) return null
      onSession?.(target.session_id)
      const res = await startTurn({ sessionId: target.session_id, message: value, request: { ...turnRequest(target, bootstrap.profile?.name ?? 'default'), ...request } })
      if (scope !== getStreamContext()) return null
      endFirstSend()
      return res
    } catch (e) {
      if (scope === getStreamContext()) {
        showToast(e instanceof Error ? e.message : String(e), 5000, 'error')
        // An unconfirmed send still shows in its chat, which owns the text now (TAL-3608).
        const created = getFirstSend()?.sessionId
        if (created && getTurnIntent(created).send?.uncertain) endFirstSend()
        else failFirstSend()
      }
      throw e
    }
  }
  // TAL-2855: a spoken turn goes through the same sends with `voice_turn`; `stopped` when the server took a stop phrase.
  const sendSpoken: TalkDeps['send'] = async (value) => {
    requestScroll('end')
    const sent = (res: Awaited<ReturnType<typeof startTurn>> | null) => {
      if (!res) throw new Error(m.loading())
      return res.reason === 'voice_stopped' || !res.stream_id ? 'stopped' as const : { streamId: res.stream_id, turnId: res.turn_id, startedAt: res.pending_started_at }
    }
    if (!session) {
      // The selected session's transcript is still loading: a spoken send must not start a new chat in its place.
      if (sessionId || getFirstSend()) throw new Error(m.loading())
      return sent(await sendFirst(value, { voice_turn: true }, (id) => getTalkSession()?.bind(id)))
    }
    const scope = getStreamContext()
    try { return sent(await startTurn({ sessionId: session.session_id, message: value, request: { ...turnRequest(session, bootstrap.profile?.name ?? 'default'), voice_turn: true } })) } catch (e) {
      if (scope === getStreamContext()) showToast(e instanceof Error ? e.message : String(e), 5000, 'error')
      throw e
    }
  }
  useLayoutEffect(() => { if (talkOwned) talkSender.send = sendSpoken })
  const startTalkMode = () => {
    stopSpeaking()
    const t = settings?.talk
    if (!t) return
    const talkTiming = { endOfSpeechMs: t.end_of_speech_ms, thinkingSound: t.thinking_sound, bargeIn: t.barge_in ? { graceMs: t.barge_in_grace_ms, multiplier: t.barge_in_threshold_multiplier } : null }
    const media = createTalkMedia({ live: liveOffered, warm: !!transcribe?.warm_supported, lang: document.documentElement.lang || 'en-US', endOfSpeechMs: talkTiming.endOfSpeechMs, pcm: t.speech_format === 'pcm', notice: m.talk_needs_you(), onLost: () => getTalkSession()?.mute(), onError: dictationError })
    talkSender.send = sendSpoken
    startTalk({ ...media, voiceNotice: talkVoiceNotice, send: sendThroughOwner, stopTurn: (id, streamId) => { void cancelTurn(id, streamId) }, now: () => performance.now(), timer: (run, ms) => { const id = setTimeout(run, ms); return () => clearTimeout(id) } },
      talkTiming, sessionId)
  }
  // The live turn feeds the reply's text and end; an approval or clarification pauses listening until it is answered.
  const liveTurn = useLiveTurn(talkOwned ? sessionId : null)
  const talkReply = talkReplyText(liveTurn)
  useEffect(() => {
    if (!talkOwned || !liveTurn) return
    getTalkSession()?.turn({ streamId: liveTurn.streamId, text: talkReply, done: isTerminal(liveTurn.status), failed: liveTurn.status === 'error' })
  }, [talkOwned, liveTurn, talkReply])
  const promptWaiting = !!clarify || !!liveTurn?.approval || !!liveTurn?.clarify
  // A clarification is answered in the composer's own text field, so the strip gives the row back until it is answered.
  const talkStrip = clarify ? null : ownTalk
  useEffect(() => { if (talkOwned) getTalkSession()?.pause(promptWaiting) }, [talkOwned, promptWaiting])
  // Closing the tab releases the microphone and audio.
  useEffect(() => {
    if (!talkOwned) return
    window.addEventListener('pagehide', endTalk)
    return () => window.removeEventListener('pagehide', endTalk)
  }, [talkOwned])

  const send = async (mode: BusyMode = effectiveMode) => {
    if (locked) return
    const value = text.trim()
    if (submitting.current || sending || (sessionId && getTurnIntent(sessionId).send)) return
    if (!value && files.length === 0) return
    if (files.some((f) => f.status === 'uploading')) { showToast(m.loading()); return }
    if (room) {
      if (files.some((f) => f.status !== 'done')) return
      submitting.current = true
      const sentFiles = files
      setText('')
      setFiles([])
      void room.onSend(value, sentFiles).then((accepted) => {
        if (!accepted) { setText((current) => current ? `${current}\n\n${value}` : value); setFiles((current) => [...sentFiles, ...current]) }
      }, (error: unknown) => {
        setText((current) => current ? `${current}\n\n${value}` : value)
        setFiles((current) => [...sentFiles, ...current])
        showErrorToast(error)
      }).finally(() => { submitting.current = false })
      return
    }
    submitting.current = true
    // `.finally` rather than try/finally: React Compiler cannot lower a `finally` clause.
    const submit = async () => {
      const interrupt = (replacement: string) => {
        if (!sessionId) return
        // The server holds the replacement before the turn stops, so it is what runs next.
        void queueDraft(replacement, true).then((accepted) => { if (accepted) void cancelTurn(sessionId, streamId ?? undefined) })
      }
      // TAL-1927: the server decides what the text does. A decision that arrives after the chat changed, or after the draft's
      // text or attachments changed, acts on nothing; the draft stays for the user to send again.
      const decisionScope = getStreamContext()
      // TAL-2922: the unsaved chat has no stored draft, so text it closed on goes back to that New Chat to send again. A
      // closed composer's cancelled classification is no error to show.
      const closedUnsaved = () => {
        if (sessionId || !returnId || textarea.current || decisionScope !== getStreamContext()) return false
        returnToComposer(returnId, text)
        return true
      }
      let decision: CommandDecision
      try { decision = await commandDecision.decide(value) } catch (e) { if (!closedUnsaved() && textarea.current) showErrorToast(e); return }
      if (closedUnsaved() || decisionScope !== getStreamContext() || textarea.current?.value.trim() !== value || stagedFiles(trayId) !== files) return
      // TAL-314: a command Web cannot run shows the server's message and keeps the text.
      if (decision.kind === 'unsupported') { showToast(decision.message, 3000); return }
      // TAL-561: a command the server runs shows its output behind a composer chip; it never reaches the model.
      if (decision.kind === 'exec') { setText(''); void runCommand(value); return }
      const cmd = decision.kind === 'client' ? decision : null
      if (cmd) {
        if (cmd.name === 'theme') { const v = ThemeSchema.safeParse(cmd.args); if (v.success) setTheme(v.data); setText(''); return }
        // TAL-2855: `/voice` starts or ends Talk mode.
        if (cmd.name === 'voice') { setText(''); if (getTalkSession()) endTalk(); else if (talkOffered) startTalkMode(); else showToast(m.voice_error(), 3000, 'error'); return }
        // A refused command (e.g. `/goal gate add` without a goal) shows the server's reason and keeps the text.
        const commandScope = getStreamContext()
        const consumed = cmd.name === 'retry' || cmd.name === 'undo' || cmd.name === 'clear'
        if (consumed) setText('')
        const restore = () => { if (consumed && commandScope === getStreamContext()) setText((current) => current.trim() ? `${current}\n\n${text}` : text) }
        let handled: boolean | 'refused'
        try { handled = await onLocalCommand(cmd.name, cmd.args, handover) } catch (e) { if (commandScope !== getStreamContext()) return; restore(); showToast(e instanceof Error ? e.message : String(e), 5000, 'error'); return }
        if (commandScope !== getStreamContext()) return
        if (handled === 'refused') { restore(); return }
        if (handled) { if (!consumed) setText((current) => current === text ? '' : current); return }
        // TAL-372: `/background` runs the prompt in a hidden session; its record and result show behind the background chip.
        if (cmd.name === 'background') {
          if (!cmd.args) { showToast(m.bg_usage(), 2000); return }
          let target: { session_id: string }
          try { target = session ?? (await onEnsureSession()) } catch (e) { showErrorToast(e); return }
          // Only the submitted draft clears; a launch that never started puts the prompt back beside anything typed since.
          setText((current) => current === text ? '' : current)
          launchBackground(target.session_id, cmd.args, () => { if (commandScope === getStreamContext()) setText((current) => current.trim() ? `${current}\n\n${text}` : text) })
          return
        }
        // TAL-518: a side question never steers or sends; its answer shows behind a composer chip, running or idle.
        if (cmd.name === 'btw') {
          if (!cmd.args) { showToast(m.cmd_btw_usage(), 2000); return }
          if (!sessionId) { showToast(m.btw_needs_chat(), 2000); return }
          setText('')
          void askBtw(cmd.args)
          return
        }
        if (cmd.name === 'queue' && busy) { requestScroll('end'); void queueDraft(cmd.args); return }
        if (cmd.name === 'steer' && busy && sessionId) { if (!cmd.args) { showToast(m.cmd_steer_no_msg(), 2000); return } requestScroll('end'); await trySteer(cmd.args); return }
        if (cmd.name === 'interrupt' && busy && sessionId) { requestScroll('end'); interrupt(cmd.args); return }
      }
      requestScroll('end')
      if (sessionId && getTurnIntent(sessionId).stop) {
        void queueDraft(cmd?.name === 'interrupt' || cmd?.name === 'queue' ? cmd.args : value, cmd ? cmd.name === 'interrupt' : busy && mode === 'interrupt')
        return
      }
      if (busy && sessionId && !nativeOwner) {
        if (mode === 'queue') { void queueDraft(value); return }
        if (mode === 'steer') { await trySteer(value); return }
        interrupt(value)
        return
      }
      // The selected session's transcript is still loading: sending must not start a new chat in its place.
      if (sessionId && !session) { showToast(m.loading()); return }
      // First send from the unsaved chat: the hero gives way and the text shows as the pending user row at once, before
      // the session or the turn exists. The index view unmounts mid-send, so a failure returns the text through the store.
      if (!session) {
        if (getFirstSend()) return
        setText('')
        await sendFirst(value).catch(() => undefined)
        return
      }
      const scope = getStreamContext()
      setText('')
      setFiles([])
      if (localStateId) clearDraft(localStateId, !session.owner_attachment)
      try {
        const target = session
        const attachments = files.flatMap((f) => (f.status === 'done' && f.upload ? [f.upload] : []))
        await startTurn({ sessionId: target.session_id, message: value, files, request: { ...turnRequest(target, bootstrap.profile?.name ?? 'default'), ...(attachments.length ? { attachments } : {}) } })
      } catch (e) {
        if (scope === getStreamContext()) showToast(e instanceof Error ? e.message : String(e), 5000, 'error')
      }
      textarea.current?.focus()
    }
    await submit().finally(() => { submitting.current = false })
  }

  const applySuggestion = (s: CommandSuggestion) => {
    if (!s.path) { setText(`/${s.name} `); textarea.current?.focus(); return }
    // The server's insertion replaces the completed word; the rest of the draft stays as typed.
    const end = s.path.from + s.path.insert.length
    setText(text.slice(0, s.path.from) + s.path.insert + text.slice(before.length))
    setCaret(end)
    requestAnimationFrame(() => { textarea.current?.focus(); textarea.current?.setSelectionRange(end, end) })
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    trackModifiers(e)
    wake()
    if (isImeEnter(e)) return
    if (palette.handleKey(e, applySuggestion)) return
    if (e.key !== 'Enter') return
    // A clarification answer is short: Enter answers on every width, whatever the chat send-key rule.
    if (clarify) { if (!e.shiftKey) { e.preventDefault(); clarify.send(value) } return }
    const isNumpad = e.code === 'NumpadEnter'
    const mobile = window.matchMedia(PHONE_QUERY).matches
    const mac = /mac/i.test(platform)
    if (e.shiftKey && !(sendKey === 'ctrl+enter' && !mac && e.ctrlKey)) return
    const mode = effectiveBusyMode(busyMode, e, platform, sendKey)
    if (sendKey === 'ctrl+enter' || mobile) {
      if (isNumpad || e.ctrlKey || (mac || mobile) && e.metaKey) { e.preventDefault(); void send(mode) }
      return
    }
    e.preventDefault()
    void send(mode)
  }
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    // A clarification answer is text only: pasted files and long text stay out of the parked message.
    if (clarify) return
    // Real files attach; string items (rich-text HTML and the like) never do. Accompanying plain text pastes natively.
    const { files: pastedFiles, imageUnavailable } = readClipboardFiles(e.clipboardData)
    if (attachmentsSupported && imageUnavailable) showToast(m.clipboard_image_unavailable(), 4000, 'error')
    const pasted = e.clipboardData.getData('text/plain')
    if (attachmentsSupported && !attachmentKinds && settings?.large_text_paste_as_attachment !== false && pasted.length > 8000) {
      e.preventDefault()
      const name = `pasted-${Date.now()}.txt`
      const file = new File([pasted], name, { type: 'text/plain' })
      pastedText.set(file, pasted)
      pastedFiles.push(file)
      showToast(m.text_pasted() + name, 2500)
    } else if (pastedFiles.length && !pasted) e.preventDefault()
    addFiles(pastedFiles)
  }
  const onDrop = (e: DragEvent<HTMLDivElement>) => { e.preventDefault(); setDragOver(false); if (!clarify) addFiles(e.dataTransfer.files) }

  const toggleDictation = () => {
    if (dictating) { recognition.current?.stop(); liveDictation.current?.stop(); return }
    const owner = { edited: false }
    dictationOwner.current = owner
    const base = text
    let written: string | null = null
    const dictated = (transcript: string) => {
      if (dictationOwner.current !== owner || owner.edited) return
      written = settings?.dictation_append === false ? transcript : `${base}${base && !base.endsWith(' ') ? ' ' : ''}${transcript}`
      setText(written)
    }
    if (liveOffered) {
      const handle = dictateLive(dictated, (error) => {
        if (dictationOwner.current !== owner) return
        dictationOwner.current = null
        if (liveDictation.current === handle) { liveDictation.current = null; setDictating(false) }
        if (!error) return
        const kind = liveDictationErrorKind(error)
        // TAL-1608: the server heard no speech, so a partial still showing gives way to the draft dictation started from;
        // edits made after it stay.
        if (kind === 'no_speech' && !owner.edited && written !== null) { const shown = written; setText((current) => current === shown ? base : current) }
        dictationError(kind, error instanceof Error ? error.message : '')
      })
      liveDictation.current = handle
      setDictating(true)
      return
    }
    if (!dictationSupported()) { showToast(m.composer_dictation_unsupported(), 3000, 'error'); return }
    const r = createRecognition(document.documentElement.lang || 'en-US')
    if (!r) return
    recognition.current = r
    r.onresult = (ev) => {
      let transcript = ''
      for (const result of Array.from(ev.results)) transcript += result[0]?.transcript ?? ''
      dictated(transcript)
    }
    r.onerror = (ev) => { if (dictationOwner.current !== owner) return; dictationOwner.current = null; recognition.current = null; dictationError(classifyDictationError(ev.error), ev.error); setDictating(false) }
    r.onend = () => { if (dictationOwner.current !== owner) return; dictationOwner.current = null; setDictating(false); recognition.current = null }
    r.start()
    setDictating(true)
  }

  // While a clarification owns the box, the message-only controls leave the footer (docs/ui-ux clarify-card).
  const hide = (key: string) => hideComposerControl(settings, answering, key)
  const addressee = m.composer_placeholder({ name: room?.name ?? bootstrap.bot_name })
  // A phone sends from the button, so its hint names the slash commands rather than keyboard chords.
  const chords = busyChords(platform, sendKey)
  const busyHint = phone
    ? busyMode === 'queue' ? m.composer_placeholder_busy_queue() : busyMode === 'interrupt' ? m.composer_placeholder_busy_interrupt() : m.composer_placeholder_busy_steer()
    : busyMode === 'queue' ? m.composer_placeholder_busy_keys_queue(chords) : busyMode === 'interrupt' ? m.composer_placeholder_busy_keys_interrupt(chords) : m.composer_placeholder_busy_keys_steer(chords)
  const placeholder = clarify ? (clarify.step.choices.length ? m.clarify_composer_placeholder_choices() : m.clarify_composer_placeholder()) : busy && !nativeOwner && settings?.show_busy_placeholder_hint !== false ? busyHint : addressee
  const onCompress = () => { void onLocalCommand('compress', '') }
  const context: ContextFigures = ({
    planGauge: session?.plan_gauge, promptCache: session?.prompt_cache, sessionId: sessionId ?? undefined, detailKey: session?.context_detail_key,
    percent: session?.context_usage_percent, used: session?.context_used_tokens, window: session?.context_window_tokens, windowSource: session?.context_window_source, thresholdPercent: session?.context_threshold_percent,
    input: session?.input_tokens, output: session?.output_tokens, cacheRead: session?.cache_read_tokens, cacheWrite: session?.cache_write_tokens, cacheHitPercent: session?.cache_hit_percent, cost: session?.estimated_cost,
    // The same manual compression `/compress` runs, offered only when the server says it would start.
    onCompress: sessionId && session?.can_compress ? onCompress : undefined, compressing: locked,
  })
  const canSend = (text.trim() !== '' || files.some((f) => f.status === 'done')) && !sending && !locked
  // Phone composer at rest: one prompt row (UIUX guide), and the strip under it folds away too. Talk mode's strip keeps
  // that row in every state.
  const collapsed = phone && !text && files.length === 0 && !busy && !focusWithin && !configOpen && !dragOver && !talkOwned
  // Phones keep their own collapsed row; a multi-line draft, attachments, an open menu, or a clarification stay expanded.
  const restAllowed = !phone && !value.includes('\n') && files.length === 0 && !configOpen && !palette.open && !clarify && !dragOver
  const resting = restRequested && restAllowed
  useEffect(() => { restBlocked.current = () => !restAllowed || (!!textarea.current && draftWraps(textarea.current, value)) })
  // Flattening and lifting ease the card's height (~200 ms) instead of snapping; reduced motion snaps. A ResizeObserver
  // keeps the last settled height, so typing never forces a layout read (UIUX guide, Composer sizing).
  const lastHeight = useRef(0)
  useEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const wrap = el.parentElement
    // The same observer records the card's bottom edge (`--composer-card-bottom`), where the wash under the composer turns
    // opaque: layout is settled inside the callback, so reading the card's offset costs nothing on the typing path.
    const ro = new ResizeObserver(() => {
      lastHeight.current = el.offsetHeight
      wrap?.style.setProperty('--composer-card-bottom', `${el.offsetTop + el.offsetHeight}px`)
    })
    ro.observe(el)
    if (wrap) ro.observe(wrap)
    return () => ro.disconnect()
  }, [])
  const restMounted = useRef(false)
  const restAnimation = useRef<Animation | null>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (!restMounted.current) { restMounted.current = true; return }
    if (!el || !lastHeight.current || typeof el.animate !== 'function' || prefersReducedMotion()) return
    // A toggle mid-animation starts from where the card is now, not from a height it never reached.
    const from = restAnimation.current ? el.getBoundingClientRect().height : lastHeight.current
    restAnimation.current?.cancel()
    const to = el.offsetHeight
    if (Math.abs(to - from) < 1) { restAnimation.current = null; return }
    const animation = el.animate([{ height: `${from}px`, overflow: 'hidden' }, { height: `${to}px`, overflow: 'hidden' }], { duration: REST_MS, easing: MOTION_EASE })
    restAnimation.current = animation
    animation.onfinish = () => { if (restAnimation.current === animation) restAnimation.current = null }
  }, [resting])
  // TAL-1336: an owner chat's server reads its processes and subagents from that owner.
  const background = useBackgroundTasks(session ? sessionId : null).data
  const backgroundTasks = background?.tasks ?? EMPTY_TASKS
  const pinnedCount = background?.pinned_count ?? 0
  const delivery = background?.delegation_status
  // TAL-2684: the server answers only this profile's canonical Bot Chat with its teammates' unsettled requests.
  const deliveries = useBotDeliveries(session ? sessionId : null).data ?? EMPTY_DELIVERIES
  const admissions = session?.owner_attachment?.admissions ?? EMPTY_ADMISSIONS
  const ownerInputs = session?.owner_attachment?.queued_input_count ?? 0
  // TAL-1043: an owner input with an unknown outcome blocks sending until it is retried or discarded, so its chip says so.
  const outcomeUnknown = admissions.some((a) => a.status === 'unknown')
  // A refused send retries, and so does one the server says it does not hold (TAL-3608); while the server cannot be read,
  // Reload asks it again (TAL-3095). An unconfirmed one has no way back into the composer: its first request may still be
  // under way, and the text sent again would be another message.
  const sendAction = (send: NonNullable<typeof intent.send>): Pick<ComposerNotice, 'action'> => {
    if (!sessionId || send.reconciling) return {}
    if (send.undelivered) return { action: { label: m.retry(), run: () => { void retryPendingTurn(sessionId)?.catch(showErrorToast) } } }
    if (send.uncertain) return { action: { label: m.reload(), run: () => { void reloadUncertainSend(sessionId).catch(showErrorToast) } } }
    return send.error && !send.files ? { action: { label: m.retry(), run: () => { void retryPendingTurn(sessionId)?.catch(() => undefined) } } } : {}
  }
  // The chips over the card: the running turn first, then runtime notices and this message's state.
  const chipNotices: ComposerNotice[] = [
    ...(busy && !liveStatusHidden ? [{ id: 'live', content: <LiveStatusPill sessionId={sessionId} background={session?.active_turn_origin === 'background' && session.active_stream_id === streamId} /> }] : []),
    ...notices,
    ...(intent.send ? [{ id: 'send', tone: intent.send.error && !intent.send.reconciling ? 'error' as const : 'neutral' as const, content: <span role="status">{intent.send.reconciling ? m.composer_send_checking() : intent.send.uncertain ? m.composer_send_unconfirmed() : intent.send.error ?? m.composer_sending()}</span>, ...sendAction(intent.send) }] : []),
    ...(intent.stop ? [{ id: 'stop', tone: intent.stop.failed ? 'error' as const : 'neutral' as const, content: <span role="status">{intent.stop.failed ? m.composer_stop_failed() : m.composer_stopping()}</span> }] : []),
    ...(btwNotice ? [btwNotice] : []),
    ...(commandNotice ? [commandNotice] : []),
    ...(dictating ? [{ id: 'dictation', content: <span className="inline-flex items-center gap-1.5" role="status"><span className="mic-dot" aria-hidden="true" />{m.voice_listening()}</span> }] : []),
    // TAL-2613: active YOLO skips approvals, so its warning always shows; the setting hides only the Turn off action.
    ...(yolo ? [{ id: 'yolo', tone: 'warning' as const, content: <><span aria-hidden="true">⚡</span><span className="truncate">{m.yolo_tab_active()}</span></>, action: hide('hide_composer_yolo') ? undefined : { label: m.yolo_turn_off(), run: onToggleYolo } }] : []),
    ...(sessionId && (pinnedCount > 0 || delivery?.visible) ? [{ id: 'background', content: <><Layers size={13} className="shrink-0" aria-hidden="true" /><span className="truncate">{delivery?.visible ? delegationSummary(delivery) : m.bg_card_count({ n: pinnedCount })}</span></>, detail: { title: m.bg_card_title(), content: <BackgroundWorkCard sessionId={sessionId} tasks={backgroundTasks} delivery={delivery} /> } }] : []),
    ...(deliveries.length ? [{ id: 'bot-deliveries', content: <><Send size={13} className="shrink-0" aria-hidden="true" /><span className="truncate">{m.bot_deliveries_count({ n: deliveries.length })}</span></>, detail: { title: m.bot_deliveries_title(), content: <BotDeliveriesCard deliveries={deliveries} /> } }] : []),
    ...(sessionId && (queued.length > 0 || ownerInputs) ? [{ id: 'queue', tone: outcomeUnknown ? 'warning' as const : undefined, content: <><ListPlus size={13} className="shrink-0" aria-hidden="true" /><span className="truncate">{outcomeUnknown ? m.owner_outcome_unknown() : m.queued_count({ n: queued.length + ownerInputs })}</span></>, detail: { title: ownerInputs ? m.owner_inputs() : m.queued_count({ n: queued.length }), content: <QueueCard sessionId={sessionId} queued={queued} onChange={onQueueChange} admissions={admissions} onAdmissionAction={props.onOwnerAction} /> } }] : []),
  ]
  // A `/btw` draft asks beside the turn instead of steering, queueing or interrupting it (TAL-518).
  const plainBusySend = nativeOwner || commandDecision.shownClient === 'btw'
  const shownMode = intent.stop ? 'queue' : effectiveMode
  const busyLabel = plainBusySend ? m.composer_send() : shownMode === 'queue' ? m.composer_queue() : shownMode === 'interrupt' ? m.composer_interrupt() : m.composer_steer()
  const stopping = busy || !!intent.stop
  const busySendVisible = stopping && !clarify && canSend
  const modeHeld = !plainBusySend && (modifiers.altKey || effectiveMode !== busyMode)
  // TAL-2855: the Talk button takes Send's place while the draft is empty and nothing is sending.
  const talkButton = talkOffered && !talk && !clarify && !text.trim() && files.length === 0 && !sending && !stopping && !locked

  // The server marks sessions Web may not continue (TAL-312); it would refuse every send, so none is offered.
  if (readOnly) return <div className="composer-wrap" id="composerWrap"><div className="mx-auto max-w-(--msg-max) px-3 py-2 text-center text-xs text-muted" role="note">{session?.owner_attachment?.reason === 'served_profile_sessions_unavailable' ? m.owner_profile_unverified() : m.session_read_only_notice()}</div></div>

  const changeWorkspace = (path: string) => onWorkspaceChange(path, handover)
  const controls = { sessionId, session, settings, pendingChoices, onExecutionModeChange, onModelChange, onReasoningChange, reasoning, reasoningLevels, reasoningSupported, speed, onWorkspaceChange: changeWorkspace, onNewWorktreeChat, onRemoveWorktree, onToolsetsChange, terminalOpen, onToggleTerminal, answering, stage, phone, collapsed, configOpen, setConfigOpen, context }

  return (
    // Drops land anywhere on the composer, the image strip above the card included (TAL-1552).
    <div ref={wrapper} className="composer-wrap" id="composerWrap" onFocus={() => { focusedHere.current = true; blurDeferred.current = false }} onBlur={(e) => { if (e.relatedTarget) return; if (pressedHere.current) blurDeferred.current = true; else setFocusWithin(false) }} onPointerDown={() => { pressedHere.current = true }} onDragOver={(e) => { e.preventDefault(); wake(); if (!clarify) setDragOver(true) }} onDragLeave={() => setDragOver(false)} onDrop={onDrop}>
      <ComposerNotices key={sessionId ?? ''} notices={chipNotices} fallbackFocus={textarea} />
      {!clarify && <AttachmentTray files={files} placement="strip" onRemove={removeFile} onRetry={retryFile} />}
      <div
        className={cn('composer-box relative z-[2] flex flex-col mx-auto max-w-(--msg-max) border-(length:--composer-border-width) border-(--composer-border-color) rounded-(--composer-radius) shadow-(--composer-shadow) transition-[border-color,box-shadow] duration-(--dur) ease-(--ease) focus-within:border-(--composer-focus-border) focus-within:shadow-(--composer-focus-shadow) focus-within:outline-none max-[641px]:rounded-(--composer-radius-phone)', dragOver && 'drag-over', clarify && 'clarify-active', resting && 'is-resting', talkStrip && 'is-talking')}
        id="composerBox"
        ref={box}
        onFocus={() => { setFocusWithin(true); wake() }}
        onPointerDown={() => { pressedInBox.current = true; wake() }}
      >
        {palette.open && <CommandPaletteList items={palette.items} stale={palette.stale} active={palette.active} listId={palette.listId} onPick={applySuggestion} onHover={palette.setActive} listRef={paletteList} onPointerDown={() => { pressedInPalette.current = true }} />}
        {dragOver && <div className="drop-hint active" id="dropHint" aria-hidden="true">{m.drop_files_to_attach()}</div>}
        {!clarify && <AttachmentTray files={files} placement="card" onRemove={removeFile} onRetry={retryFile} onEditPaste={editPaste} />}
        <textarea
          ref={textarea}
          id="msg"
          rows={1}
          value={value}
          // Typing silences a reply being read aloud (Settings > Speech).
          onChange={(e) => { stopSpeaking(); setValue(e.target.value); setCaret(e.target.selectionEnd) }}
          onSelect={(event) => {
            const el = event.currentTarget
            setCaret(el.selectionEnd)
            if (document.activeElement === el) lastCursor.current = { sessionId, cursor: { start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection } }
          }}
          onKeyDown={onKeyDown}
          onKeyUp={trackModifiers}
          onBlur={(e) => {
            resetModifiers()
            const pressed = pressedInPalette.current
            pressedInPalette.current = false
            if (!document.hasFocus()) return
            const related = e.relatedTarget
            const inPalette = pressed
              || (related instanceof Node && !!paletteList.current?.contains(related))
              || (related === null && !!paletteList.current?.matches?.(':hover'))
            if (!inPalette) palette.dismiss()
          }}
          onPaste={onPaste}
          placeholder={placeholder}
          aria-label={clarify ? clarify.step.question : addressee}
          aria-autocomplete={palette.open ? 'list' : undefined}
          aria-controls={palette.open ? palette.listId : undefined}
          aria-activedescendant={palette.activeId}
          role={palette.open ? 'combobox' : undefined}
          aria-expanded={palette.open ? true : undefined}
        />
        {talkStrip && <TalkStrip talk={talkStrip} />}
        <div ref={footer} className={cn('composer-footer', stage !== 'full' && 'cf-icons', stage === 'burger' && 'cf-burger', collapsed && 'cf-collapsed')}>
          {!room && <ComposerControls {...controls} placement="footer" />}
          <div className="composer-right flex gap-1.5 items-center shrink-0 max-[641px]:flex-none max-[641px]:w-auto max-[641px]:justify-end max-[641px]:min-w-0">
            <div className="composer-tools flex items-center gap-0.5">
              {attachmentsSupported && !hide('hide_composer_attach') && (
                <AttachControl owner={`${trayId}\n${bootstrap.profile?.name ?? ''}\n${clarify ? `${clarify.pending.clarify_id ?? ''}:${String(clarify.index)}` : ''}`} onFiles={addFiles} fallbackFocus={textarea} kinds={attachmentKinds} />
              )}
              {!hide('hide_composer_mic') && (liveOffered || dictationSupported()) && <button type="button" className={cn('icon-btn mic-btn has-tooltip', dictating && 'active')} id="btnMic" data-tooltip={dictating ? m.voice_dictate_active() : m.voice_dictate()} aria-label={dictating ? m.voice_dictate_active() : m.voice_dictate()} aria-pressed={dictating} onClick={toggleDictation}><Mic size={16} aria-hidden="true" /></button>}
            </div>
            {!room && quotaChipShown(settings) && <QuotaChip {...chatModelChoice(session, pendingChoices)} />}
            {!room && !hide('hide_composer_context') && <ContextRing {...context} />}
            {clarify && (
              <button type="button" onClick={() => clarify.send(value)} disabled={!canAnswer} className="send-btn has-tooltip has-tooltip--left" id="btnClarifySend" data-tooltip={clarify.index < clarify.total - 1 ? m.composer_clarify_next() : m.composer_clarify()} aria-label={clarify.index < clarify.total - 1 ? m.composer_clarify_next() : m.composer_clarify()}>
                <ArrowUp size={14} aria-hidden="true" />
              </button>
            )}
            {talkButton && <TalkButton onStart={startTalkMode} />}
            {(!clarify || stopping) && !talkButton && <div className="send-actions" data-stopping={stopping}>
              <div className="send-primary">
                {!clarify && <button type="button" onClick={() => { void send() }} disabled={stopping || !canSend} inert={stopping} aria-hidden={stopping} className="send-btn has-tooltip has-tooltip--left" id={stopping ? undefined : 'btnSend'} data-tooltip={m.composer_send()} aria-label={m.composer_send()} title={m.composer_send()}>
                  <ArrowUp size={14} aria-hidden="true" />
                </button>}
                <button type="button" onClick={() => { if (sessionId) void cancelTurn(sessionId) }} inert={!stopping} aria-hidden={!stopping} disabled={!stopping || session?.owner_attachment?.can_interrupt === false || !!intent.stop && !intent.stop.failed} className="send-btn stop has-tooltip has-tooltip--left" id="btnStop" data-tooltip={intent.stop && !intent.stop.failed ? m.composer_stopping() : m.composer_stop()} aria-label={intent.stop && !intent.stop.failed ? m.composer_stopping() : m.composer_stop()} title={intent.stop && !intent.stop.failed ? m.composer_stopping() : m.composer_stop()}>
                  <Square size={12} fill="currentColor" strokeWidth={0} aria-hidden="true" />
                </button>
              </div>
              <div className="send-busy" data-visible={busySendVisible} inert={!busySendVisible} aria-hidden={!busySendVisible}>
                <button type="button" onClick={(event) => { void send(effectiveBusyMode(busyMode, event, platform, sendKey)) }} disabled={!busySendVisible} className="send-btn send-mode" id={stopping ? 'btnSend' : undefined} data-mode-held={modeHeld} aria-label={busyLabel} title={busyLabel}>
                  {([[plainBusySend ? 'send' : 'steer', plainBusySend ? ArrowUp : CornerUpRight], ['queue', ListPlus], ['interrupt', SkipForward]] as const).map(([mode, Icon]) => <span key={mode} className="send-mode-icon" data-active={plainBusySend ? mode === 'send' : mode === shownMode} aria-hidden="true"><Icon size={14} /></span>)}
                  <span className="send-mode-label" aria-hidden="true">{busyLabel}</span>
                </button>
              </div>
            </div>}
          </div>
          {!room && <ComposerControls {...controls} placement="panel" />}
        </div>
      </div>
      {/* T3 Code's context strip: where the message runs (workspace, toolsets, profile), tucked under the card. */}
      {!room && <ComposerControls {...controls} placement="strip" />}
      {ownTalk && <TalkFullScreen talk={ownTalk} title={talkTitle ?? session?.title ?? bootstrap.bot_name} workspace={talkWorkspace ?? session?.workspace_name} />}
    </div>
  )
}
