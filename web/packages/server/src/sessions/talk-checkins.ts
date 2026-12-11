import type { TalkCheckin } from '@maudecode/talaria-web-contracts'
import { SidecarError } from '../sidecar/client.js'

const FIRST_CHECKIN_MS = 5_000
const NEXT_CHECKIN_MS = 15_000
const HISTORY_LIMIT = 5
const MAX_WORDS = 16

interface Work {
  started: number
  title: string | null
  progress: string | null
  history: string[]
  lastAttempt: number
}

interface Conversation {
  listeners: number
  work: Map<string, Work>
  userMessage: string
  due: number
  timer?: NodeJS.Timeout
  inFlight: boolean
  revision: number
}

interface CheckinContext {
  title: string
  elapsed_seconds: number
  progress: string | null
  last_user_message: string
  earlier_checkins: string[]
}

/** Owns transient Talk presence, timing and history, scoped to the same profile and session as its channel. */
export class TalkCheckins {
  private readonly conversations = new Map<string, Conversation>()

  constructor(
    private readonly profileIdentity: (profile: string) => string,
    private readonly generate: (sessionId: string, profile: string, context: CheckinContext, current: () => boolean) => Promise<string>,
    private readonly publish: (profile: string, event: TalkCheckin) => void,
    private readonly log: (line: string) => void = () => undefined,
  ) {}

  private key(sessionId: string, profile: string): string { return JSON.stringify([this.profileIdentity(profile), sessionId]) }

  /** Whether a Talk client listens to this session in this profile: the one answer to "is Talk on here". */
  hasListeners(sessionId: string, profile: string): boolean { return (this.conversations.get(this.key(sessionId, profile))?.listeners ?? 0) > 0 }

  private conversation(key: string): Conversation {
    let state = this.conversations.get(key)
    if (!state) {
      state = { listeners: 0, work: new Map(), userMessage: '', due: Date.now() + FIRST_CHECKIN_MS, inFlight: false, revision: 0 }
      this.conversations.set(key, state)
    }
    return state
  }

  join(sessionId: string, profile: string): () => void {
    const key = this.key(sessionId, profile)
    const state = this.conversation(key)
    state.listeners += 1
    if (state.listeners === 1) this.reset(sessionId, profile)
    return () => {
      state.listeners -= 1
      if (state.listeners === 0) this.reset(sessionId, profile)
    }
  }

  reset(sessionId: string, profile: string, userMessage?: string): void {
    const state = this.conversations.get(this.key(sessionId, profile))
    if (!state) return
    if (userMessage !== undefined) state.userMessage = userMessage
    state.revision += 1
    state.due = Date.now() + FIRST_CHECKIN_MS
    this.arm(sessionId, profile, state)
  }

  start(sessionId: string, profile: string, id: string, title: string | null, userMessage?: string): void {
    const state = this.conversation(this.key(sessionId, profile))
    const work = state.work.get(id)
    if (work) {
      if (work.title !== null) { work.title = title; return }
      work.title = title
      work.progress = null
    } else {
      state.work.set(id, { title, progress: null, started: Date.now(), history: [], lastAttempt: -Infinity })
    }
    this.reset(sessionId, profile, userMessage)
  }

  progress(sessionId: string, profile: string, id: string, text: string): void {
    const work = this.conversations.get(this.key(sessionId, profile))?.work.get(id)
    if (work && text) work.progress = text
  }

  stop(sessionId: string, profile: string, id: string, ended = false): void {
    const state = this.conversations.get(this.key(sessionId, profile))
    const work = state?.work.get(id)
    if (!state || !work) return
    if (ended) state.work.delete(id)
    else work.title = null
    state.revision += 1
    this.arm(sessionId, profile, state)
  }

  private arm(sessionId: string, profile: string, state: Conversation): void {
    clearTimeout(state.timer)
    delete state.timer
    if (!state.listeners && !state.work.size && !state.inFlight) this.conversations.delete(this.key(sessionId, profile))
    if (!state.listeners || state.inFlight) return
    const active = [...state.work].filter(([, work]) => work.title !== null).sort(([, a], [, b]) => a.lastAttempt - b.lastAttempt)[0]
    if (!active) return
    state.timer = setTimeout(() => { void this.checkin(sessionId, profile, state, ...active) }, Math.max(0, state.due - Date.now()))
    state.timer.unref()
  }

  private async checkin(sessionId: string, profile: string, state: Conversation, id: string, work: Work): Promise<void> {
    if (!work.title || !state.listeners) return
    const revision = state.revision
    const current = () => state.revision === revision
    state.inFlight = true
    work.lastAttempt = Date.now()
    state.due = work.lastAttempt + NEXT_CHECKIN_MS
    try {
      const text = firstSentence(await this.generate(sessionId, profile, {
        title: work.title, elapsed_seconds: Math.floor((work.lastAttempt - work.started) / 1_000), progress: work.progress,
        last_user_message: state.userMessage, earlier_checkins: [...work.history],
      }, current))
      if (!current() || !text || work.history.includes(text)) return
      const words = [...new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)].filter((word) => word.isWordLike)
      if (!words.length || words.length > MAX_WORDS) return
      this.publish(profile, { session_id: sessionId, text, work_id: id })
      work.history.push(text)
      if (work.history.length > HISTORY_LIMIT) work.history.shift()
      state.due = Date.now() + NEXT_CHECKIN_MS
    } catch (error) {
      // A check-in is optional when the voice model is unavailable. TAL-1024: the condition only; the error text can carry the provider's response.
      this.log(`[webui] Talk check-in failed for ${sessionId}: ${error instanceof SidecarError ? error.condition : (error as Error).name}`)
    }
    finally { state.inFlight = false; this.arm(sessionId, profile, state) }
  }
}

/** The reply's first sentence: a model asked for one short sentence sometimes adds a second. */
function firstSentence(text: string): string {
  return ([...new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(text.trim())][0]?.segment ?? '').trim()
}
