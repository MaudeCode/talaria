import type { MessageReactionView, TurnSummaryPart, TurnUsage } from '@maudecode/talaria-web-contracts'
import { Popover } from '@base-ui/react/popover'
import { ContextMenu, Menu, MenuItem } from '../../ui/Menu'
import { memo, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { AlertTriangle, ArrowUp, CalendarClock, Copy, GitBranch, Info, ListChecks, Pencil, Reply, RotateCcw, ShieldX, SmilePlus, Shrink, Volume2, Webhook, type LucideIcon } from 'lucide-react'
import { m } from '../../paraglide/messages.js'
import type { BackgroundLine, Message } from '@maudecode/talaria-web-contracts'
import { StatusIcon } from '../background/BackgroundWork'
import { Markdown } from './render/Markdown'
import { rowText } from './render/text'
import type { ActivityMode } from './blocks/Worklog'
import { activityText, continuedActivity, persistedActivity } from './turnActivity'
import type { LiveTurn } from '../../stream/reducer'
import { TurnActivityView } from './TurnActivityView'
import { CollapsedBody } from './CollapsedBody'
import type { VisibleMessage } from './useTranscript'
import { Badge } from '../../ui/Badge'
import { IconButton } from '../../ui/Button'
import { cn } from '../../ui/cn'
import { POPUP_MOTION } from '../../ui/popupMotion'
import { formatDate } from '../../ui/States'
import { rawFileUrl } from '../../api/endpoints'
import { appUrl } from '../../lib/appRoot'
import { TranscriptActivityLine } from './TranscriptActivityLine'
import { copyWithToast } from '../../lib/clipboard'
import { speak } from '../voice/tts'
import { ImageLightbox, type LightboxImage } from './ImageLightbox'
import { usageDetailLines } from '../composer/chips'
import { useLocale } from '../../i18n/useLocale'
import { formatCompact, formatElapsed } from '../../i18n/units'
import { landSent } from './sendMotion'
import { revealQuestion } from './viewportAnchor'

export interface RowActions {
  onReply?: (row: VisibleMessage) => void
  onQuoteSelection?: (text: string) => void
  onReact?: (row: VisibleMessage, action: MessageReactionView['actions'][number]) => void
  onEdit?: (row: VisibleMessage, text: string) => void
  onRegenerate?: (row: VisibleMessage) => void
  onBranch?: (row: VisibleMessage) => void
}

/** One message action. TAL-1154: the hover bar and the right-click and long-press menu render the same list. */
interface MessageAction { label: string; Icon: LucideIcon; run: () => void; className?: string }

function replyActions(row: VisibleMessage, actions: RowActions): MessageAction[] {
  return row.thread_id && actions.onReply ? [{ label: m.group_reply(), Icon: Reply, run: () => actions.onReply?.(row) }] : []
}

function ActionButtons({ items }: { items: readonly MessageAction[] }) {
  // Folding the phone composer on pointer focus can move an action before its click.
  return items.map(({ label, Icon, run, className }) => <IconButton key={label} label={label} className={cn('h-6 w-6', className)} onPointerDown={(event) => event.preventDefault()} onClick={run}><Icon size={12} aria-hidden="true" /></IconButton>)
}

/** `row` opens `items` on right-click and long-press; links, selections and code-block controls in it keep the browser's menu. */
function MessageMenu({ items, row }: { items: readonly MessageAction[]; row: ReactElement }) {
  if (!items.length) return row
  return <ContextMenu label={m.message_menu()} trigger={row}>{items.map(({ label, run }) => <MenuItem key={label} onClick={run}>{label}</MenuItem>)}</ContextMenu>
}

/** Extends the existing row footer and Menu; both message roles share these counts and actions. */
function MessageReactions({ row, actions }: { row: VisibleMessage; actions: RowActions }) {
  const view = row.message.reaction_view
  if (!view || (!view.state.items.length && !view.actions.length)) return null
  const label = (emoji: string, mine: boolean) => mine ? m.reaction_remove({ emoji }) : m.reaction_add({ emoji })
  return <span className="message-reactions inline-flex flex-wrap items-center gap-1" role="group" aria-label={m.message_reaction_group({ number: String(row.index + 1) })}>
    {view.state.items.map((item) => {
      const action = view.actions.find((action) => action.emoji === item.emoji)
      return <button key={item.emoji} type="button" className="message-reaction" aria-pressed={item.mine}
        aria-label={`${label(item.emoji, item.mine)}, ${item.count}`} disabled={!action || !actions.onReact}
        onClick={() => { if (action) actions.onReact?.(row, action) }}><span aria-hidden="true">{item.emoji} {item.count}</span></button>
    })}
    {!!view.actions.length && actions.onReact && <Menu side="top" align="end" label={m.message_reactions()}
      trigger={<IconButton className="message-reaction-trigger" label={m.message_reactions()}><SmilePlus size={14} aria-hidden="true" /></IconButton>}>
      {view.actions.map((action) => <MenuItem className="min-h-11" key={action.emoji ?? 'remove'}
        onClick={() => actions.onReact?.(row, action)}>
        {action.emoji === null ? m.reaction_clear() : label(action.emoji, view.state.selected === action.emoji)}
      </MenuItem>)}
    </Menu>}
  </span>
}

function AttachmentList({ message, sessionId }: { message: Message; sessionId: string | undefined }) {
  const [enlarged, setEnlarged] = useState<number | null>(null)
  const images: LightboxImage[] = []
  const items = (message.attachments ?? []).map((a, i) => {
    const name = a.filename ?? a.name ?? a.path?.split('/').pop() ?? `file-${i + 1}`
    const href = a.download_url ? appUrl(a.download_url).href : a.path && sessionId ? appUrl(rawFileUrl(sessionId, a.path)).href : undefined
    const image = a.kind === 'image' && href ? images.push({ name, src: href }) - 1 : undefined
    return { name, href, image }
  })
  if (items.length === 0) return null
  return (
    <>
      <ul className="mt-2 flex flex-wrap gap-2" aria-label={m.attachments_label()}>
        {items.map(({ name, href, image }, i) => (
          <li key={`${name}-${i}`} className="attachment-chip rounded-md border border-border bg-surface px-2 py-1 text-[12px] text-text">
            {image !== undefined
              ? <button type="button" aria-label={m.image_enlarge({ name })} className="flex min-h-11 min-w-11 cursor-zoom-in items-center justify-center" onClick={() => setEnlarged(image)}><img src={href} alt={name} className="max-h-48 rounded" loading="lazy" /></button>
              : href ? <a href={href} target="_blank" rel="noopener noreferrer" className="underline">{name}</a> : <span>{name}</span>}
          </li>
        ))}
      </ul>
      <ImageLightbox images={images} index={enlarged} onIndexChange={setEnlarged} />
    </>
  )
}

export const UserMessageRow = memo(function UserMessageRow({ row, renderMarkdown, sessionId, actions, pending = false, arrive = false }: { row: VisibleMessage; renderMarkdown: boolean; sessionId: string | undefined; actions: RowActions; pending?: boolean; /** The user just sent it: it lands from below as it mounts (TAL-1753). */ arrive?: boolean }) {
  // TAL-2682: the server's typed text when the row's text carries the Agent's image notes, whose photos are attachments.
  const text = row.message._display_content ?? rowText(row.message)
  // Decided at mount: the same row staying on screen as the stream takes it over never lands twice.
  const [lands] = useState(arrive)
  const rowRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (lands && rowRef.current) landSent(rowRef.current, text) }, [lands, text])
  const items: MessageAction[] = pending ? [] : [
    ...replyActions(row, actions),
    { label: m.copy(), Icon: Copy, run: () => copyWithToast(text) },
    // The stored text, image notes included: the cut restores only stored attachments, so the notes keep the photos (TAL-2682).
    ...(actions.onEdit ? [{ label: m.edit_message(), Icon: Pencil, run: () => actions.onEdit?.(row, rowText(row.message)) }] : []),
    ...(actions.onBranch ? [{ label: m.branch_from_here(), Icon: GitBranch, run: () => actions.onBranch?.(row) }] : []),
  ]
  return <MessageMenu items={items} row={
    <div ref={rowRef} className="msg-row" data-role="user" data-msg-idx={pending ? undefined : row.index} data-message-key={row.key} data-live-user={pending ? "1" : undefined} aria-busy={pending || undefined}>
      <AttachmentList message={row.message} sessionId={sessionId} />
      {/* A photo sent without words has no bubble under it. */}
      {text && <CollapsedBody excerpt={row.message._display_truncated ? row.message._display_excerpt : undefined}>
        {(excerpt) => <div className="msg-body">{renderMarkdown ? <Markdown text={excerpt ?? text} /> : <div className="whitespace-pre-wrap">{excerpt ?? text}</div>}</div>}
      </CollapsedBody>}
      {!pending && <div className="msg-foot">
        <MessageReactions row={row} actions={actions} />
        {row.message.timestamp ? <span className="msg-time">{formatDate(row.message.timestamp)}</span> : null}
        <ActionButtons items={items} />
      </div>}
    </div>
  } />
})

function reviewLabel(state: NonNullable<BackgroundLine['review_state']>): string {
  switch (state) {
    case 'waiting': return m.background_review_waiting()
    case 'reviewing': return m.background_review_reviewing()
    case 'reviewed': return m.background_review_reviewed()
    case 'failed': return m.background_review_failed()
    case 'unknown': return m.background_review_unknown()
  }
}

/** The server stamps every line's `review_state`; the contract keeps it optional, which reads as unknown. */
function lineReviewState(line: BackgroundLine): NonNullable<BackgroundLine['review_state']> {
  return line.review_state ?? 'unknown'
}

function reviewDescription(line: BackgroundLine, parentReview: BackgroundLine['review_state']): string {
  return `${line.label}. ${reviewLabel(lineReviewState(line))}${parentReview && parentReview !== lineReviewState(line) ? ` ${m.background_review_parent({ state: reviewLabel(parentReview) })}` : ''}`
}

function BackgroundLineRow({ line, parentReview }: { line: BackgroundLine; parentReview: BackgroundLine['review_state'] }) {
  const description = reviewDescription(line, parentReview)
  return (
    <li className="flex items-center gap-2" aria-label={description} title={description}>
      <StatusIcon status={lineReviewState(line)} size={14} />
      <span className={cn('min-w-0 truncate', line.kind === 'command' && 'font-mono')} title={line.label}>{line.label}</span>
    </li>
  )
}

/**
 * TAL-460: an automatic background wakeup the server marked `_background_update`, in its chronological place as one quiet
 * line per finished item, never as the user's own bubble. The Agent's reply follows as an ordinary assistant message;
 * the full notification (copyable) opens from the lines. TAL-1962: the lines are one marker-style disclosure.
 */
export const BackgroundUpdateRow = memo(function BackgroundUpdateRow({ row }: { row: VisibleMessage }) {
  const update = row.message._background_update
  if (!update) return null
  const text = rowText(row.message)
  const lines = <ul className="flex flex-col gap-1">{update.lines.map((line, i) => <BackgroundLineRow key={i} line={line} parentReview={update.review_state} />)}</ul>
  const description = update.lines.map((line) => reviewDescription(line, update.review_state)).join(', ')
  const body = <>
    <CollapsedBody excerpt={row.message._display_truncated ? row.message._display_excerpt : undefined}>
      {(excerpt) => <div className="msg-body whitespace-pre-wrap">{excerpt ?? text}</div>}
    </CollapsedBody>
    <div className="msg-foot">
      {row.message.timestamp ? <span className="msg-time">{formatDate(row.message.timestamp)}</span> : null}
      <IconButton label={m.copy()} className="h-6 w-6" onClick={() => copyWithToast(text)}><Copy size={12} aria-hidden="true" /></IconButton>
    </div>
  </>
  if (row.message._talaria_activity) return <div className="msg-row" data-role="activity" data-origin={row.message._talaria_activity.origin} data-msg-idx={row.index} data-message-key={row.key}>
    <TranscriptActivityLine activity={row.message._talaria_activity} title={description} label={lines}>{body}</TranscriptActivityLine>
  </div>
  return <div className="msg-row" data-role="background" data-msg-idx={row.index} data-message-key={row.key}>
    <TranscriptActivityLine title={description} icon={null} label={lines}>{body}</TranscriptActivityLine>
  </div>
})

/**
 * TAL-305: a marker the server stamped `_marker_kind` (a compaction summary, a preserved task list, a refused ask or a scheduled task's prompt), one quiet line in its
 * place like a notice, titled by its kind, never anyone's message. TAL-1566: no card. The body opens from the title:
 * `_marker_body` when sent, else `content`.
 */
export const MarkerRow = memo(function MarkerRow({ row }: { row: VisibleMessage }) {
  const { message } = row
  const activity = message._talaria_activity
  if (activity) {
    if (message._background_update) return <BackgroundUpdateRow row={row} />
    const body = activity.details
    return <div className="msg-row" data-role="activity" data-origin={activity.origin} data-msg-idx={row.index} data-message-key={row.key}>
      <TranscriptActivityLine activity={activity}>
        {body ? <div className="msg-body whitespace-pre-wrap">{body}</div> : null}
      </TranscriptActivityLine>
    </div>
  }
  if (!message._marker_kind) return null
  if (message._marker_kind === 'scheduled_task') return <ScheduledTaskRow row={row} />
  // TAL-2057: an ask the safety filter refused, under the server's notice, greyed and without any action.
  if (message._marker_kind === 'content_refused') return (
    <div className="msg-row" data-role="marker" data-marker-kind="content_refused" data-msg-idx={row.index} data-message-key={row.key}>
      {message._refused_notice ? <TranscriptActivityLine title={message._refused_notice} icon={<ShieldX size={14} aria-hidden="true" className="shrink-0" />} /> : null}
      <CollapsedBody excerpt={message._display_truncated ? message._display_excerpt : undefined}>
        {(excerpt) => <div className="msg-body whitespace-pre-wrap">{excerpt ?? rowText(message)}</div>}
      </CollapsedBody>
    </div>
  )
  const tasks = message._marker_kind === 'preserved_task_list'
  const Icon = tasks ? ListChecks : Shrink
  const text = message._marker_body ?? rowText(message)
  return (
    <div className="msg-row" data-role="marker" data-msg-idx={row.index} data-message-key={row.key}>
      <TranscriptActivityLine title={tasks ? m.marker_preserved_task_list() : m.marker_context_compaction()} icon={<Icon size={14} aria-hidden="true" className="shrink-0" />}>
          <CollapsedBody excerpt={message._marker_body === undefined && message._display_truncated ? message._display_excerpt : undefined}>
            {(excerpt) => <div className="msg-body whitespace-pre-wrap">{excerpt ?? text}</div>}
          </CollapsedBody>
      </TranscriptActivityLine>
    </div>
  )
})

/**
 * TAL-2638: a cron run's prompt, titled with the skills it loaded, showing the job's own text in place of the Agent's cron
 * instructions. Copy copies the stored prompt in full.
 */
function ScheduledTaskRow({ row }: { row: VisibleMessage }) {
  const { message } = row
  const locale = useLocale()
  const skills = message._marker_skills ?? []
  const title = skills.length ? m.marker_scheduled_task_skills({ skills: new Intl.ListFormat(locale, { type: 'conjunction' }).format(skills) }) : m.marker_scheduled_task()
  const text = rowText(message)
  const items: MessageAction[] = [{ label: m.copy(), Icon: Copy, run: () => copyWithToast(text) }]
  return <MessageMenu items={items} row={
    <div className="msg-row" data-role="marker" data-marker-kind="scheduled_task" data-msg-idx={row.index} data-message-key={row.key}>
      <TranscriptActivityLine title={title} icon={<CalendarClock size={14} aria-hidden="true" className="shrink-0" />} />
      <CollapsedBody excerpt={message._display_truncated ? message._display_excerpt : undefined}>
        {(excerpt) => <div className="msg-body mt-2 whitespace-pre-wrap">{excerpt ?? message._marker_body ?? text}</div>}
      </CollapsedBody>
      <div className="msg-foot">
        {message.timestamp ? <span className="msg-time">{formatDate(message.timestamp)}</span> : null}
        <ActionButtons items={items} />
      </div>
    </div>
  } />
}

/** The line for a group discussion waiting at its cap, by the server's notice kind. */
export const pausedNotice = { paused_max_rounds: () => m.group_paused_rounds(), paused_max_messages: () => m.group_paused_messages() }

/** A server-classified notice, one quiet line in its place, never a reply. */
export const NoticeRow = memo(function NoticeRow({ row }: { row: VisibleMessage }) {
  const kind = row.message._notice_kind
  const paused = kind === 'paused_max_rounds' || kind === 'paused_max_messages' ? pausedNotice[kind]() : null
  const failed = kind !== 'session_finalize' && kind !== 'lead_assigned' && kind !== 'auto_routed' && paused === null
  const assignment = row.message._lead_assignment
  const Icon = failed ? AlertTriangle : Info
  return (
    <div className="msg-row" data-role="notice" data-msg-idx={row.index} data-message-key={row.key}>
      <p role="note" className="flex items-center gap-2 text-[13px] text-muted">
        <Icon size={14} aria-hidden="true" className={cn("shrink-0", failed && "text-warning")} />
        <span className="min-w-0">{paused ?? (assignment ? assignment.lead === null ? m.group_auto_routed({ members: assignment.assignees.join(', ') }) : assignment.assignees.length ? m.group_lead_assigned({ lead: assignment.lead, members: assignment.assignees.join(', ') }) : m.group_lead_took({ lead: assignment.lead }) : rowText(row.message))}</span>
      </p>
    </div>
  )
})

/**
 * TAL-816: a webhook or cron delivery the server stamped `_delivery` (the Agent mirrored it into a messaging chat), shown
 * as a notice titled by its source with the delivered text beneath, never as the user's own bubble.
 */
export const DeliveryRow = memo(function DeliveryRow({ row }: { row: VisibleMessage }) {
  const delivery = row.message._delivery
  if (!delivery) return null
  const Icon = delivery.kind === 'webhook' ? Webhook : CalendarClock
  const label = delivery.kind === 'webhook' ? m.delivery_webhook({ name: delivery.name }) : m.delivery_cron({ name: delivery.name })
  return (
    <div className="msg-row" data-role="delivery" data-msg-idx={row.index} data-message-key={row.key}>
      <section role="note" aria-label={label} className="rounded-md border border-border bg-surface px-3 py-2 text-[13px]">
        <p className="flex items-center gap-2 text-muted">
          <Icon size={14} aria-hidden="true" className="shrink-0" />
          <span className="min-w-0">{label}</span>
          {row.message.timestamp ? <span className="msg-time ml-auto shrink-0">{formatDate(row.message.timestamp)}</span> : null}
        </p>
        <div className="mt-1">
          <CollapsedBody excerpt={row.message._display_truncated ? row.message._display_excerpt : undefined}>
            {(excerpt) => <div className="msg-body"><Markdown text={excerpt ?? delivery.body} /></div>}
          </CollapsedBody>
        </div>
      </section>
    </div>
  )
})

/** TAL-1076: the reply's own in/out tokens, opening its cache and estimated-cost figures; every value is the server's. */
function TurnUsageMeta({ usage }: { usage: TurnUsage }) {
  const locale = useLocale()
  const figures = { input: formatCompact(locale, usage.input_tokens), output: formatCompact(locale, usage.output_tokens) }
  const details = usageDetailLines({ input: usage.input_tokens, output: usage.output_tokens, cacheRead: usage.cache_read_tokens, cacheWrite: usage.cache_write_tokens, cacheHitPercent: usage.cache_hit_percent, cost: usage.estimated_cost })
  return (
    <Popover.Root>
      <Popover.Trigger className="msg-turn-usage rounded-sm font-mono text-[11px] tabular-nums text-muted opacity-75 outline-none hover:opacity-100 focus-visible:ring-2 focus-visible:ring-(--focus-ring)" aria-label={m.turn_usage_label(figures)}>{m.turn_usage_summary(figures)}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="start" sideOffset={6} className="z-[1500]">
          <Popover.Popup aria-label={m.turn_usage_label(figures)} className={cn('flex max-w-[min(22rem,calc(100vw-2rem))] flex-col gap-0.5 rounded-md border border-border bg-surface px-3 py-2 text-xs leading-relaxed text-text shadow-md outline-none', POPUP_MOTION)}>
            {details.map((d) => <span key={d} className="tabular-nums text-muted">{d}</span>)}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}

/** TAL-2339: one part of a turn's summary in the reader's words; the server counted it. */
function turnSummaryPartText({ key, count }: TurnSummaryPart): string {
  switch (key) {
    case 'files_changed': return m.turn_summary_files_changed({ count })
    case 'memories_saved': return m.turn_summary_memories_saved({ count })
    case 'skills_updated': return m.turn_summary_skills_updated({ count })
    case 'schedules_changed': return m.turn_summary_schedules_changed({ count })
    case 'tasks_updated': return m.turn_summary_tasks_updated({ count })
    case 'messages_sent': return m.turn_summary_messages_sent({ count })
  }
}

/** `continuation`: the live turn that continues this running scene (TAL-374). `tokenUsage`: the `show_token_usage` setting.
 *  `tps`: the `show_tps` setting, independent of `tokenUsage` (TAL-2150). */
export const AssistantMessageRow = memo(function AssistantMessageRow({ row, name, mode, actions, tts, tokenUsage = false, tps = false, isLast, retainHeight = isLast, sessionId, scope, continuation }: { row: VisibleMessage; name: string; mode: ActivityMode; actions: RowActions; tts: boolean; tokenUsage?: boolean; tps?: boolean; isLast: boolean; retainHeight?: boolean; sessionId?: string | undefined; scope?: string | undefined; continuation?: LiveTurn | undefined }) {
  const activity = continuation ? continuedActivity(persistedActivity(row), continuation) : persistedActivity(row)
  const content = activityText(activity)
  const parts = row.assistantRows ?? [row]
  const run = row.message as { _turnDuration?: number | null; _usedModel?: string | null }
  const speed = tps && typeof row.message._turnTps === 'number' ? row.message._turnTps : null
  const locale = useLocale()
  const meta = [typeof run._turnDuration === 'number' ? formatElapsed(locale, run._turnDuration) : null, run._usedModel || null].filter(Boolean).join(' · ')
  const summary = (activity.summary ?? []).map(turnSummaryPartText).join(' · ')
  const ref = useRef<HTMLDivElement>(null)
  const jumpToQuestion = () => {
    let prev = ref.current?.previousElementSibling
    while (prev && !(prev instanceof HTMLElement && prev.dataset.role === 'user')) prev = prev.previousElementSibling
    if (prev) revealQuestion(prev, true)
  }
  const copyAction = { label: m.copy(), Icon: Copy, run: () => copyWithToast(content) }
  const leadingActions = replyActions(row, actions)
  const trailingActions: MessageAction[] = [
    ...(tts && content.trim() ? [{ label: m.speak_message(), Icon: Volume2, run: () => { void speak(content) } }] : []),
    ...(actions.onRegenerate && isLast ? [{ label: m.regenerate_response(), Icon: RotateCcw, run: () => actions.onRegenerate?.(row) }] : []),
    { label: m.jump_to_question_label(), Icon: ArrowUp, run: jumpToQuestion, className: 'msg-question-jump-btn' },
  ]
  return <MessageMenu items={[...leadingActions, copyAction, ...trailingActions]} row={
    <div ref={ref} className="msg-row assistant-turn" data-role="assistant" data-member-author={row.author === undefined ? undefined : '1'} data-msg-idx={row.index} data-message-key={row.key} data-latest={retainHeight ? '1' : undefined}>
      <div className="msg-role assistant"><span className="msg-role-name">{name}</span>{row.scheduled && <Badge tone="border-border text-muted">{m.group_scheduled()}</Badge>}{row.message.badge && <span className="msg-badge">{row.message.badge}</span>}</div>
      <div className="assistant-turn-blocks">
        <TurnActivityView activity={activity} mode={mode} sessionId={sessionId} scope={scope} />
        {parts.map((part) => <AttachmentList key={part.key} message={part.message} sessionId={undefined} />)}
      </div>
      <div className={cn('msg-foot', isLast && 'msg-foot-latest')} data-turn-summary={summary ? '1' : undefined}>
        {parts.map((part) => <MessageReactions key={part.key} row={part} actions={actions} />)}
        {row.message.timestamp ? <span className="msg-time">{formatDate(row.message.timestamp)}</span> : null}
        {/* TAL-2339: the turn's summary follows the duration and model on the footer's one line, which cuts it first. */}
        {(meta || summary) && <span className="msg-run-meta font-mono text-[11px] tabular-nums text-muted opacity-75" title={summary ? [meta, summary].filter(Boolean).join(' · ') : undefined}>{meta && <span className="msg-run-info">{meta}{summary ? ' · ' : null}</span>}{summary && <span className="msg-turn-summary">{summary}</span>}</span>}
        {speed !== null && <span className="msg-turn-tps whitespace-nowrap font-mono text-[11px] tabular-nums text-muted opacity-75" title={`${speed} tok/s`}>{Math.round(speed)} tok/s</span>}
        {tokenUsage && row.message._turnUsage && <TurnUsageMeta usage={row.message._turnUsage} />}
        <span className="ml-auto" aria-hidden="true" />
        <ActionButtons items={[...leadingActions, ...(row.message._copy_button === true ? [copyAction] : []), ...trailingActions]} />
      </div>
    </div>
  } />
})
