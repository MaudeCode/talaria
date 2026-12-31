import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, CircleArrowUp } from 'lucide-react'
import { Link } from '@tanstack/react-router'
import type { SessionOutlineEntry } from '@maudecode/talaria-web-contracts'
import type { Attachment } from '@maudecode/talaria-web-contracts'
import { m } from '../../paraglide/messages.js'
import type { LiveTurn } from '../../stream/reducer'
import { isTerminal } from '../../stream/reducer'
import { AssistantMessageRow, BackgroundUpdateRow, DeliveryRow, MarkerRow, NoticeRow, UserMessageRow, type RowActions } from './MessageRow'
import { LiveTurnView } from './LiveTurnView'
import type { VisibleMessage } from './useTranscript'
import { WorklogDisclosureProvider, type ActivityMode } from './blocks/Worklog'
import { groupAssistantTurns, isReplyRow, persistedActivity, toolIdsOf } from './turnActivity'
import { cn } from '../../ui/cn'
import { Button, IconButton } from '../../ui/Button'
import { LoadingState } from '../../ui/States'
import { onScrollRequest, requestComposerRest } from './sendMotion'
import { QuoteSelection } from './QuoteSelection'
import { useAutoRead } from './useAutoRead'
import { useLiveTurn } from '../../stream/store'
import { VirtualHistory, type HistoryVirtualizer } from './VirtualHistory'
import { firstRowPast, nextBoxed, readerAnchorRow, revealQuestion, rowBoxes } from './viewportAnchor'
import { LIVE_INDEX, Outline } from './Outline'
import { enterTranscript } from '../../lib/motion'
import { useMarkdownRendererReady } from './render/Markdown'
import { TranscriptSkeleton } from './TranscriptSkeleton'

const VIRTUALIZE_AT = 200
const NO_ACTIONS: RowActions = {}
const NO_ATTACHMENTS: Attachment[] = []
const NO_ROWS: VisibleMessage[] = []

/**
 * TAL-2410: an entry lays the history out from the top and then jumps to the end, so the rows that land on screen were
 * skipped at their 300px placeholder (chat.css) and would resize a frame after the first paint, a frame before the
 * follow can catch up. The tail covering the pane and the browser's look-ahead above it lays out for real before the
 * jump instead; each row remembers that height once painted, so the override goes after the next frame.
 */
function layOutTail(pane: HTMLElement): void {
  const rows = pane.querySelectorAll<HTMLElement>('.messages-history > .msg-row')
  const revealed: HTMLElement[] = []
  const reach = pane.clientHeight + 2 * window.innerHeight
  for (let i = rows.length - 1, covered = 0; i >= 0 && covered < reach; i--) {
    const row = rows[i]
    if (!row) break
    if (!row.style.contentVisibility) { row.style.contentVisibility = 'visible'; revealed.push(row) }
    covered += row.offsetHeight
  }
  if (revealed.length) requestAnimationFrame(() => requestAnimationFrame(() => { for (const row of revealed) row.style.removeProperty('content-visibility') }))
}
/** How long a `?msg=` landing marks its row; the `msg-landed` animation (chat.css) runs as long. */
const LANDED_MS = 1600
/** How long after a wheel or touch move a scroll still counts as the reader's own. */
const HAND_SCROLL_MS = 250

export interface TranscriptProps {
  switching?: boolean
  rows: VisibleMessage[]
  showReasoning?: boolean | undefined
  disclosureScope?: string | undefined
  live: LiveTurn | null
  /** The connected chat owns its text subscription here; controlled transcript views pass `live` alone. */
  subscribeToStream?: boolean
  assistantName: string
  mode: ActivityMode
  renderUserMarkdown: boolean
  autoFollow: boolean
  sessionId: string | undefined
  /** `?msg=<key>` deep link: entry lands on this row instead of the bottom. */
  focusKey?: string | undefined
  actions: RowActions
  tts: boolean
  /** `show_token_usage` setting: each reply's own token summary in its footer (TAL-1076). */
  tokenUsage?: boolean
  /** `show_tps` setting: each reply's own tokens per second in its footer (TAL-2150). */
  tps?: boolean
  /** `tts_auto_read` setting: speak each reply this view watched finish. */
  autoRead?: boolean
  truncated: boolean
  /** Absolute index of the oldest loaded message; it drops with every older page, visible rows or not. */
  loadedFrom: number
  onLoadOlder: (retry?: boolean, beforePrepend?: () => void) => void
  loadingOlder: boolean
  olderError?: boolean
  emptyState: React.ReactNode
  /** Local submitted intent, shown through the existing user renderer until the server identifies its row. */
  pendingUserText?: string | undefined
  pendingAttachments?: Attachment[] | undefined
  /** The submitted message's `request_id`: the row that carries it takes the pending one's place. */
  pendingRequestId?: string | undefined
  showJumpButtons: boolean
  /** `virtualize_transcript` setting; off by default because variable-height rows made long chats oscillate. */
  virtualizeLongTranscripts: boolean
  /** `fade_text_effect` setting (TAL-2148): the streaming reply's new words fade in. */
  fadeText?: boolean
  /** `transparent_stream_event_timestamps` setting (TAL-2149): in transparent mode each activity row shows its time. */
  eventTimestamps?: boolean
  /** `session_endless_scroll` setting (TAL-2148): older pages load on scroll; off, only the load button loads them. */
  endlessScroll?: boolean
  /** `show_conversation_outline` setting (TAL-2152): the outline, read again whenever `revision` changes; absent, it is off. */
  outline?: { revision: string } | undefined
}

/**
 * The transcript pane. Settled rows come from the session payload; the live
 * turn renders at the tail. A live user row is shown while the server has not
 * yet persisted the pending user message. Lists over VIRTUALIZE_AT rows are
 * virtualized with TanStack Virtual.
 */
export function Transcript(props: TranscriptProps) {
  const { assistantName, mode, renderUserMarkdown, autoFollow, sessionId, focusKey, actions, tts, truncated, loadedFrom, onLoadOlder, loadingOlder, olderError = false, emptyState, pendingUserText, pendingRequestId, showJumpButtons, virtualizeLongTranscripts, endlessScroll = true } = props
  const subscribedLive = useLiveTurn(props.subscribeToStream ? sessionId ?? null : null)
  const live = props.subscribeToStream ? subscribedLive : props.live
  // TAL-2410: a history that arrives before the renderer chunk keeps the skeleton until the chunk settles, so its rows
  // mount once at their rendered height instead of reflowing from raw text under the reader. Only the persisted history
  // waits: the user's own message and the live turn below it render at once.
  const hasHistory = props.rows.length > 0
  const holding = !useMarkdownRendererReady(hasHistory) && hasHistory
  const rawRows = holding ? NO_ROWS : props.rows
  const scrollRef = useRef<HTMLDivElement>(null)
  const prependRef = useRef<{ from: number; anchors: { key: string; top: number; height: number }[]; height: number; offset: number } | null>(null)
  const [pinned, setPinned] = useState(true)
  const [atTop, setAtTop] = useState(true)
  // The live turn gives way to the server's scene as soon as a terminal frame brings the settled session.
  const showLive = !!live && (!isTerminal(live.status) || live.doneSession === null)
  const grouped = groupAssistantTurns(rawRows)
  const streamId = live?.streamId, turnId = live?.turnId, claimsPersistedRows = live?.claimsPersistedRows, userMessageId = live?.userMessageId
  const { rows, hasLiveUser, hasPersistedPending, hasPendingRequest } = (() => {
    // A live turn attached without replay cannot restore the rows the server already persisted, so it leaves them visible.
    // The live turn owns rows the server already stamped with its turn id.
    const rows = showLive && claimsPersistedRows ? grouped.filter((row) => row.message.role !== 'assistant' || (row.turnKey !== streamId && row.turnKey !== turnId)) : grouped
    return {
      rows,
      hasLiveUser: rows.some((row) => row.message.role === 'user' && row.message.message_id === userMessageId),
      hasPersistedPending: streamId !== undefined && rows.some((row) => row.message.role === 'user' && ((userMessageId !== null && row.message.message_id === userMessageId) || row.message._turn_id === streamId || (turnId !== null && row.message._turn_id === turnId))),
      hasPendingRequest: pendingRequestId !== undefined && rows.some((row) => row.message.request_id === pendingRequestId),
    }
  })()
  // A live turn attached without replay continues the running scene the server shipped for its persisted rows (TAL-374).
  const continued = (showLive && streamId !== undefined && !claimsPersistedRows ? rows.find((row) => isReplyRow(row.message) && (row.turnKey === streamId || row.turnKey === turnId)) : undefined)
  const continuedTools = (continued ? toolIdsOf(persistedActivity(continued)) : undefined)
  const lastRowIsUser = rows.length > 0 && rows[rows.length - 1]?.message.role === 'user' && !rows[rows.length - 1]?.message._marker_kind && !rows[rows.length - 1]?.message._delivery
  const showLiveUser = !!live && !isTerminal(live.status) && (live.userText.trim() !== '' || live.userAttachments.length > 0) && (live.userMessageId !== null || !lastRowIsUser) && !hasLiveUser
  // The submitted occurrence uses one slot until the server's identified row takes over.
  // It is found by server identity, including in a terminal snapshot that beats the POST response. A new chat's first
  // send has no id until its turn starts, and no earlier turn to be mistaken for.
  const persistedPending = pendingRequestId === undefined ? !!live && hasPersistedPending : hasPendingRequest
  const pending = pendingUserText !== undefined && !persistedPending
  const liveUserText = pending ? pendingUserText : showLiveUser ? (live?.userText ?? '') : ''
  // Built once per text and attachments, so a streamed token frame leaves the user's bubble unrendered.
  const liveUserAttachments = pending ? props.pendingAttachments ?? NO_ATTACHMENTS : live?.userAttachments ?? NO_ATTACHMENTS
  const liveUserRow: VisibleMessage = ({ index: -1, key: 'pending-user', message: { role: 'user', message_id: 'pending-user', content: liveUserText, attachments: liveUserAttachments } })
  useAutoRead(props.autoRead === true, rows, live, !showLive)
  const lastAssistantIndex = rows.findLastIndex((row) => isReplyRow(row.message))
  const virtualize = virtualizeLongTranscripts && rows.length > VIRTUALIZE_AT

  // `pin` is the only writer of `pinned`, so the ref never trails it.
  const pinnedRef = useRef(pinned)
  const pin = (next: boolean) => { pinnedRef.current = next; setPinned(next) }
  // Entering a session settles at its bottom as its rows and layout arrive, even with auto-follow off,
  // until the reader scrolls up or a turn streams (auto-follow alone governs streamed content).
  const settlingRef = useRef(false)
  const streaming = showLive && !!live && !isTerminal(live.status)
  const followsRef = useRef((): boolean => false)
  useLayoutEffect(() => { followsRef.current = () => pinnedRef.current && (autoFollow || (settlingRef.current && !streaming)) })
  useEffect(() => { if (streaming) settlingRef.current = false }, [streaming])
  const lastTopRef = useRef(0)

  // The first visible row and its offset from the pane's top. A scroll event moves it with the content; a size change above it does not.
  const readerAnchor = useRef<{ key: string; top: number } | null>(null)
  // A `?msg=` target is the anchor until the reader moves: rows measured around it must not carry it out of view.
  const focusAnchor = useRef<string | null>(null)
  const anchorFrame = useRef<number | null>(null)
  const rememberReaderAnchor = () => {
    // Following owns the scroll position; a reader anchor is only used away from the bottom.
    if (followsRef.current()) { readerAnchor.current = null; return }
    if (anchorFrame.current !== null) return
    anchorFrame.current = requestAnimationFrame(() => {
      anchorFrame.current = null
      if (followsRef.current()) return
      const pane = scrollRef.current
      if (!pane) return
      const bounds = pane.getBoundingClientRect()
      readerAnchor.current = null
      // The target holds the view until the reader moves or something else carries it out of view (a jump to the start).
      const focused = focusAnchor.current
      const focus = focused === null ? null : pane.querySelector<HTMLElement>(`[data-message-key="${CSS.escape(focused)}"]`)?.getBoundingClientRect()
      if (focused !== null && focus) {
        if (focus.bottom > bounds.top && focus.top < bounds.bottom) { readerAnchor.current = { key: focused, top: focus.top - bounds.top }; return }
        focusAnchor.current = null
      }
      // Rows are in visual order; the locator measures O(log n) of them, not every row above the reader (TAL-1631).
      const rows = [...pane.querySelectorAll<HTMLElement>('[data-message-key]')]
      const box = rowBoxes(rows)
      const index = readerAnchorRow(rows.length, bounds.top, bounds.bottom, box)
      const key = rows[index]?.dataset.messageKey
      const rect = box(index)
      if (key && rect) readerAnchor.current = { key, top: rect.top - bounds.top }
    })
  }
  // Away from the bottom, the reader's row stays where it was through every size change above it.
  // A scroll that precedes its browser event leaves the anchor behind the reader, so it is dropped until the next capture.
  const restoreReaderAnchor = () => {
    const pane = scrollRef.current
    if (pane && pane.scrollTop !== lastTopRef.current) readerAnchor.current = null
    const anchor = readerAnchor.current
    if (!pane || !anchor || followsRef.current()) return
    const row = pane.querySelector<HTMLElement>(`[data-message-key="${CSS.escape(anchor.key)}"]`)
    if (!row) return
    const drift = row.getBoundingClientRect().top - pane.getBoundingClientRect().top - anchor.top
    if (drift === 0) return
    pane.scrollTop += drift
    lastTopRef.current = pane.scrollTop
  }

  useLayoutEffect(() => () => {
    if (anchorFrame.current !== null) cancelAnimationFrame(anchorFrame.current)
    anchorFrame.current = null
  }, [props.disclosureScope, sessionId, focusKey])

  // A hand scroll (wheel or touch) that moves the transcript asks the composer to rest; a gesture against an edge
  // moves nothing, and programmatic follow and entry jumps record their own position, so neither does.
  const handAtRef = useRef(-Infinity)
  const onReaderInput = () => { prependRef.current = null; readerAnchor.current = null; focusAnchor.current = null }
  const onReaderScroll = () => { onReaderInput(); handAtRef.current = performance.now() }

  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const max = el.scrollHeight - el.clientHeight
    const distance = max - el.scrollTop
    // Clamped, so rubber-band overscroll past either edge reads as no movement.
    const clamp = (top: number) => Math.min(Math.max(top, 0), max)
    if (performance.now() - handAtRef.current < HAND_SCROLL_MS && clamp(el.scrollTop) !== clamp(lastTopRef.current)) requestComposerRest()
    // While following, only the reader moving up leaves the bottom; layout that lands between a jump and its scroll event does not.
    if (distance < 80) pin(true)
    else if (!followsRef.current() || el.scrollTop < lastTopRef.current) { pin(false); settlingRef.current = false }
    // The anchor rides the scroll until the next capture, so a size change measured in between is still corrected.
    const anchor = readerAnchor.current
    if (anchor) readerAnchor.current = { key: anchor.key, top: anchor.top - (el.scrollTop - lastTopRef.current) }
    lastTopRef.current = el.scrollTop
    rememberReaderAnchor()
    setAtTop(el.scrollTop < 40)
  }

  const scrollToBottom = (smooth = false) => {
    const el = scrollRef.current
    if (!el) return
    if (settlingRef.current) layOutTail(el)
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
    // Record our own jump now: a reader scroll merged into the same scroll event must still read as upward.
    if (!smooth) lastTopRef.current = el.scrollTop
    readerAnchor.current = null
    pin(true)
  }

  // Follow while pinned: track every size change of the content (each streamed line, each
  // folding disclosure) and of the pane itself before paint, instead of catching up in jumps.
  const innerRef = useRef<HTMLDivElement>(null)
  const empty = rows.length === 0 && (holding || !truncated) && !showLive && !pending && !liveUserText
  // The disclosure provider below is keyed by this scope, so a new session brings a new pane to observe.
  const scope = props.disclosureScope ?? sessionId
  useLayoutEffect(() => {
    const inner = innerRef.current
    const pane = scrollRef.current
    if (!inner || !pane) return
    const follow = (fromMutation = false) => {
      // Settling entry must follow lazy content synchronously; steady streaming can wait for resize.
      if (fromMutation && !settlingRef.current && followsRef.current() && performance.now() - handAtRef.current >= HAND_SCROLL_MS) return
      // A reader scroll can precede its browser event; reconcile it before following a DOM mutation.
      if (pane.scrollTop !== lastTopRef.current) { readerAnchor.current = null; onScroll() }
      if (followsRef.current()) scrollToBottom(false)
      else restoreReaderAnchor()
      rememberReaderAnchor()
    }
    follow()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => follow())
    observer.observe(inner)
    observer.observe(pane)
    // Suspense can move a reader's anchor without changing the total content height.
    const mutations = new MutationObserver(() => follow(true))
    mutations.observe(inner, { childList: true, subtree: true, characterData: true })
    return () => { observer.disconnect(); mutations.disconnect() }
  }, [empty, scope, scrollToBottom, rememberReaderAnchor, restoreReaderAnchor, onScroll])

  // A submit returns to the end wherever the reader was, and the next layout follows it there (T3 Code's scrollToEnd).
  useEffect(() => onScrollRequest('end', () => { settlingRef.current = true; scrollToBottom(false) }), [scrollToBottom])
  // The composer grew (a tab row, the resting card lifting): a reader at the end stays there, whatever auto-follow
  // says, because this is the composer covering the end rather than new content arriving.
  useEffect(() => onScrollRequest('follow', () => { if (pinnedRef.current) scrollToBottom(false) }), [scrollToBottom])

  // Set by VirtualHistory while the history is virtualized.
  const virtualizerRef = useRef<HistoryVirtualizer | null>(null)
  const estimateSize = (i: number) => {
    const row = rows[i]
    // Keep a rekeyed turn near the viewport until its new contents can be measured.
    const previous = prependRef.current?.anchors.find((anchor) => row?.key !== anchor.key && row?.assistantRows?.some((part) => part.key === anchor.key))
    return previous?.height ?? (row?.message.role === 'user' ? 96 : 220)
  }

  // Entry is keyed by the session scope (and a `?msg=` link), never by row keys: sessions can share them, and older rows change the first.
  // TAL-2152: an outline jump is an entry too, with the target's position so its page loads and a steer finds its turn.
  const entryRef = useRef<{ focus: string | undefined; pagedAt?: number; index?: number; jump?: boolean } | null>(null)
  const [jumps, setJumps] = useState(0)
  const jumpTo = (entry: SessionOutlineEntry) => {
    entryRef.current = { focus: entry.message_id, index: entry.index, jump: true }
    setJumps((n) => n + 1)
  }
  const requestOlder = (retry = false) => {
    const pane = scrollRef.current
    if (!pane || loadingOlder || (olderError && !retry)) return
    if (!entryRef.current) { pin(false); settlingRef.current = false }
    // Capture at response time: the reader can keep scrolling while the page is in flight.
    onLoadOlder(retry, () => {
      prependRef.current = null
      if (entryRef.current) return
      const top = pane.getBoundingClientRect().top
      const elements = [...pane.querySelectorAll<HTMLElement>('[data-message-key]')]
      const box = rowBoxes(elements)
      const first = firstRowPast(elements.length, top, box)
      // The following row stays keyed when the first visible assistant turn absorbs an older part.
      const anchors = (first < 0 ? [] : [first, nextBoxed(box, first + 1, elements.length)]).flatMap((index) => {
        const key = elements[index]?.dataset.messageKey
        const bounds = box(index)
        return key && bounds ? [{ key, top: bounds.top - top, height: bounds.height }] : []
      })
      if (anchors.length) prependRef.current = { from: loadedFrom, anchors, height: pane.scrollHeight, offset: pane.scrollTop }
    })
  }
  useLayoutEffect(() => {
    const saved = prependRef.current
    const pane = scrollRef.current
    if (!saved || !pane || loadedFrom >= saved.from) return
    let frame = 0
    let passes = 0
    // A merged turn gets a new key and has no remembered intrinsic height yet.
    // Measure it while restoring the reader, then return it to off-screen containment.
    const revealed = virtualize ? [] : rows.flatMap((row) => {
      if (!saved.anchors.some((anchor) => row.key !== anchor.key && row.assistantRows?.some((part) => part.key === anchor.key))) return []
      const element = pane.querySelector<HTMLElement>(`[data-message-key="${CSS.escape(row.key)}"]`)
      return element ? [element] : []
    })
    for (const element of revealed) element.style.contentVisibility = 'visible'
    const release = () => { for (const element of revealed) element.style.removeProperty('content-visibility') }
    // A prepend can enable virtualization; its new rows measure over several frames.
    const restore = () => {
      if (prependRef.current !== saved) { release(); return }
      let offset = saved.offset + pane.scrollHeight - saved.height
      for (const candidate of saved.anchors) {
        const anchor = pane.querySelector<HTMLElement>(`[data-message-key="${CSS.escape(candidate.key)}"]`)
        if (anchor) {
          offset = pane.scrollTop + anchor.getBoundingClientRect().top - pane.getBoundingClientRect().top - candidate.top
          break
        }
        if (virtualize) {
          const index = rows.findIndex((row) => row.key === candidate.key)
          const item = virtualizerRef.current?.measurementsCache[index]
          const list = pane.querySelector<HTMLElement>('[data-virtual-history]')
          if (item && list) { offset = item.start + list.offsetTop - candidate.top; break }
        }
      }
      if (virtualize) virtualizerRef.current?.scrollToOffset(offset)
      else pane.scrollTop = offset
      lastTopRef.current = pane.scrollTop
      passes += 1
      if (passes < 12) frame = requestAnimationFrame(restore)
      else { prependRef.current = null; release() }
    }
    restore()
    return () => { cancelAnimationFrame(frame); release() }
  }, [loadedFrom, rows, virtualize])
  // A new entry (session scope or `?msg=` link) starts pinned: the state resets while rendering, its refs before layout.
  const [entered, setEntered] = useState({ scope, focusKey })
  if (entered.scope !== scope || entered.focusKey !== focusKey) {
    setEntered({ scope, focusKey })
    setPinned(true)
  }
  // TAL-1922: the row a `?msg=` link landed on is marked briefly; a new entry or unmount clears it.
  const landedRef = useRef<{ frame: number; timer?: number; row?: HTMLElement } | null>(null)
  const clearLanded = () => {
    const landed = landedRef.current
    landedRef.current = null
    if (!landed) return
    cancelAnimationFrame(landed.frame)
    clearTimeout(landed.timer)
    landed.row?.removeAttribute('data-landed')
  }
  useLayoutEffect(() => clearLanded, [])
  useLayoutEffect(() => { clearLanded(); prependRef.current = null; readerAnchor.current = null; focusAnchor.current = null; entryRef.current = { focus: focusKey }; settlingRef.current = true; lastTopRef.current = 0; pinnedRef.current = true }, [scope, focusKey])
  useLayoutEffect(() => {
    const entry = entryRef.current
    if (!entry || rows.length === 0) return
    // A grouped turn is keyed by its first assistant message but answers for every message it holds.
    const byKey = entry.focus ? rows.findIndex((row) => row.key === entry.focus || !!row.assistantRows?.some((part) => part.key === entry.focus)) : -1
    // A question still streaming is its turn's prompt row once the server shows it, else the live question below the history.
    const liveTarget = entry.jump && byKey < 0 && entry.index === LIVE_INDEX
    // A jump's position also finds a row the transcript shows inside another (a steer in its turn) once its page is loaded.
    const index = liveTarget ? rows.findLastIndex((row) => row.message.role === 'user' && streamId !== undefined && (row.message._turn_id === streamId || (!!turnId && row.message._turn_id === turnId)))
      : byKey >= 0 || entry.index === undefined || loadedFrom > entry.index ? byKey : rows.findLastIndex((row) => row.index <= (entry.index ?? -1))
    // A linked message pages until it appears; an error keeps its target for explicit retry.
    // Progress follows the loaded offset: a page can join an existing grouped row or hold no visible rows at all.
    if (index < 0 && entry.focus && !liveTarget && truncated && !olderError && (entry.pagedAt !== loadedFrom || loadingOlder)) {
      if (entry.pagedAt !== loadedFrom && !loadingOlder) { entry.pagedAt = loadedFrom; requestOlder() }
      return
    }
    if (index < 0 && entry.focus && olderError) return
    entryRef.current = null
    readerAnchor.current = null
    const key = index >= 0 ? rows[index]?.key ?? '' : 'pending-user'
    const find = () => scrollRef.current?.querySelector<HTMLElement>(index < 0 ? '[data-live-user="1"]' : `[data-message-key="${CSS.escape(key)}"]`)
    const target = (index >= 0 && !virtualize) || (index < 0 && liveTarget) ? find() : null
    // A jump whose message is gone leaves the reader where they are; a live question already gone is at the end.
    if (!target && (index < 0 || !virtualize)) { if (!entry.jump || liveTarget) scrollToBottom(false); return }
    pin(false)
    settlingRef.current = false
    focusAnchor.current = key || null
    if (target) {
      if (entry.jump) revealQuestion(target)
      else target.scrollIntoView({ block: 'center' })
      lastTopRef.current = scrollRef.current?.scrollTop ?? 0
    } else virtualizerRef.current?.scrollToIndex(index, { align: entry.jump ? 'start' : 'center' })
    if (!entry.jump && index >= 0) {
      // On the frame after the jump, so the mark outlasts the layout the jump set off; a virtualized row mounts by then.
      clearLanded()
      const landed: { frame: number; timer?: number; row?: HTMLElement } = { frame: 0 }
      landedRef.current = landed
      landed.frame = requestAnimationFrame(() => {
        const row = find()
        if (!row || landedRef.current !== landed) return
        row.setAttribute('data-landed', '')
        landed.row = row
        landed.timer = window.setTimeout(() => { if (landedRef.current === landed) clearLanded() }, LANDED_MS)
      })
    }
    if (entry.jump) {
      // Focus follows the jump; a virtualized row mounts on the next frame.
      const focusTarget = (row: HTMLElement | null | undefined) => { if (!row) return; row.tabIndex = -1; row.focus({ preventScroll: true }) }
      if (target) focusTarget(target)
      else requestAnimationFrame(() => focusTarget(find()))
    }
    rememberReaderAnchor()
  }, [rows, loadedFrom, virtualize, truncated, loadingOlder, olderError, jumps, requestOlder, pin, scrollToBottom, rememberReaderAnchor])

  const entrance = useRef<Animation[] | null>(null)
  useLayoutEffect(() => {
    if (!props.switching || focusKey || !scrollRef.current || entrance.current || (!rows.length && !showLive)) return
    entrance.current = enterTranscript(scrollRef.current)
  }, [props.switching, focusKey, rows.length, showLive])
  useLayoutEffect(() => () => { for (const animation of entrance.current ?? []) animation.cancel(); entrance.current = null }, [])

  const sentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const pane = scrollRef.current
    const sentinel = sentinelRef.current
    if (!endlessScroll || !pane || !sentinel || !truncated || loadingOlder || olderError || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) requestOlder()
    }, { root: pane, rootMargin: `${pane.clientHeight}px 0px 0px 0px` })
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [scope, endlessScroll, truncated, loadingOlder, olderError, requestOlder])

  const continuedTurn = continued ? live ?? undefined : undefined
  const renderRow = (row: VisibleMessage, i: number) => (
    row.message._talaria_activity
      ? <MarkerRow key={row.key} row={row} />
      : row.message._background_update
      ? <BackgroundUpdateRow key={row.key} row={row} />
      : row.message._marker_kind
      ? <MarkerRow key={row.key} row={row} />
      : row.message._notice_kind
      ? <NoticeRow key={row.key} row={row} />
      : row.message._delivery
      ? <DeliveryRow key={row.key} row={row} />
      : row.message.role === 'user'
      ? <UserMessageRow key={row.key} row={row} renderMarkdown={renderUserMarkdown} sessionId={sessionId} actions={actions} />
      : <AssistantMessageRow sessionId={sessionId} scope={props.disclosureScope} key={row.key} row={row} name={row.author ?? assistantName} mode={mode} actions={actions} tts={tts} tokenUsage={props.tokenUsage ?? false} tps={props.tps ?? false} isLast={i === lastAssistantIndex && !showLive} retainHeight={i === lastAssistantIndex} continuation={row === continued ? continuedTurn : undefined} />
  )
  // Reuse mounted history; the opt-in virtualizer still creates only its visible window.
  const renderedRows = virtualize ? null : rows.map(renderRow)

  return (
    <WorklogDisclosureProvider key={scope} scope={scope ?? ""} showReasoning={props.showReasoning} fadeText={props.fadeText} eventTimestamps={props.eventTimestamps}>
    <div className="messages-shell relative flex flex-1 min-h-0">
      {sessionId && actions.onQuoteSelection && <QuoteSelection key={`${scope ?? ''}:${sessionId}`} transcript={scrollRef} onQuote={actions.onQuoteSelection} />}
      <div ref={scrollRef} onScroll={onScroll} onWheel={(e) => { if (e.deltaY !== 0) onReaderScroll() }} onTouchMove={onReaderScroll} onPointerDown={onReaderInput} onKeyDown={onReaderInput} className={cn('messages relative z-0 flex flex-1 flex-col min-h-0 min-w-0 px-5 overflow-y-auto overflow-x-hidden [-webkit-overflow-scrolling:touch] touch-pan-y overscroll-y-contain [overflow-anchor:none] max-[641px]:pl-[max(10px,env(safe-area-inset-left,0))] max-[641px]:pr-[max(10px,env(safe-area-inset-right,0))]', empty && 'messages-empty')} id="messages" role="log" aria-live="off" aria-relevant="additions">
        {empty ? (holding ? <TranscriptSkeleton /> : emptyState) : (
          <div ref={innerRef} className="messages-inner mx-auto w-full max-w-(--msg-max) pt-5 pb-[calc(var(--composer-h,0px)+2rem)] max-[641px]:pt-3 max-[641px]:max-w-full max-[641px]:overflow-x-clip max-[641px]:[word-break:break-word] max-[641px]:min-w-0" id="msgInner">
            {truncated && !holding && (
              <div ref={sentinelRef} className="flex h-11 shrink-0 items-center justify-center" data-history-sentinel>
                {loadingOlder ? <LoadingState compact /> : olderError ? <div role="alert" className="flex items-center gap-2 text-sm text-muted">{m.error_generic()}<Button variant="ghost" className="min-h-11" onClick={() => requestOlder(true)}>{m.retry()}</Button></div> : endlessScroll ? null : <IconButton variant="ghost" label={m.transcript_load_earlier()} onClick={() => { requestOlder() }}><CircleArrowUp aria-hidden="true" /></IconButton>}
              </div>
            )}
            {holding ? <TranscriptSkeleton /> : virtualize ? (
              <VirtualHistory rows={rows} estimateSize={estimateSize} handle={virtualizerRef} renderRow={renderRow} anchorKey={() => readerAnchor.current?.key ?? null} onCommit={restoreReaderAnchor} />
            ) : <div className="messages-inner messages-history">{renderedRows}</div>}
            {(pending || showLiveUser) && <UserMessageRow row={liveUserRow} renderMarkdown={renderUserMarkdown} sessionId={sessionId} actions={NO_ACTIONS} pending arrive={pending} />}
            {showLive && live && <LiveTurnView turn={live} name={assistantName} mode={mode} userVisible omitToolIds={continuedTools} />}
            {/* The settled error row carries the message; only the frame's continuation link lives outside the session. */}
            {!showLive && live?.error?.continuationSessionId && <Link to="/session/$sessionId" params={{ sessionId: live.error.continuationSessionId }} className="mt-1 inline-block text-[13px] text-accent-text underline">{m.live_continuation()}</Link>}
          </div>
        )}
      </div>
      {props.outline && sessionId && <Outline key={sessionId} sessionId={sessionId} revision={props.outline.revision} live={live} pane={scrollRef} onJump={jumpTo} />}
      {showJumpButtons && !atTop && rows.length > 3 && (
        <button type="button" className="session-jump-btn session-jump-btn--start" onClick={() => scrollRef.current?.scrollTo({ top: 0 })} aria-label={m.jump_to_start()}>
          <ArrowUp size={12} aria-hidden="true" /> <span className="max-[640px]:hidden">{m.jump_to_start()}</span>
        </button>
      )}
      {!pinned && !empty && (
        <button type="button" className="scroll-to-bottom-btn" onClick={() => scrollToBottom(true)} aria-label={m.scroll_to_bottom()}>
          <ArrowDown size={12} aria-hidden="true" /> <span className="max-[640px]:hidden">{m.scroll_to_bottom()}</span>
        </button>
      )}
    </div>
    </WorklogDisclosureProvider>
  )
}
