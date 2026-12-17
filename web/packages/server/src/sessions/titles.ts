/** Session title generation after the first exchange (Python `api/streaming.py` title helpers). */
import { messageText, stripWorkspacePrefix, withheldPromptText } from './merge.js'
import { attachedFilesNamed, splitImageNotes, userPromptText } from './prompt-text.js'
import { attachmentPrefix, blobKeyForPath, type BlobStore } from './storage/blobs.js'
import { guessMime } from '../workspace/upload.js'
import { resolvePathLikePython } from '../workspace/paths.js'
import { isDict, oneLine, str } from '../util.js'

export const GENERATED_TITLE_MAX_CHARS = 50
const TITLE_CONTEXT_CHARS = 2000
const PASTE_TITLE_CHARS = 1000

export function stripThinkingMarkup(text: string, trim = true): string {
  const stripped = text.replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, '').replace(/<think(?:ing)?\b[^>]*>[\s\S]*/i, '')
  return trim ? stripped.trim() : stripped
}

export function looksInvalidGeneratedTitle(text: unknown): boolean {
  const s = str(text)
  if (!s.trim()) return true
  return /<think>|<\|channel\|>thought|<\|turn\|>thinking/i.test(s) || /^\s*(the|ther)\s+user\s+/i.test(s) || /^\s*user\s+\w+\s+/i.test(s)
    || /\b(they|user)\s+want(s)?\s+me\s+to\b/i.test(s) || /^\s*(i|we)\s+(should|need to|will|can)\b/i.test(s) || /^\s*let me\b/i.test(s) || /^\s*here(?:'s| is) (?:a |my )?(?:thinking|thought)/i.test(s)
}

export function isBadNewTitle(text: unknown): boolean {
  if (looksInvalidGeneratedTitle(text)) return true
  const s = str(text).trim()
  const token = s.replace(/[\s.!?]+$/, '')
  if (/^(?:pong|ping|yes|no|yep|nope|hi|hello|hey|thanks|thank you|sure|k|kk|cool|nice|lol|ok|okay|done)$/i.test(token)) return true
  return /^\s*(ok|okay|done|all set|complete|completed|finished)\b[\s.!?]*$/i.test(s)
}

// Match Hermes's title limits. NFC counts decomposed Hangul as syllables;
// NFKC folds fullwidth punctuation for judgment without changing the saved title.
function isAnswerShaped(title: string): boolean {
  const normalized = title.normalize('NFKC').trim()
  if (normalized.split(/\s+/).length > 12) return true
  const cjk = title.normalize('NFC').match(/[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff01-\uff9f\u{20000}-\u{3134f}]/gu)?.length ?? 0
  return cjk > 40 || (cjk > 20 && /[。!?,]|\.(?:\s|$)/u.test(normalized))
}

const TITLE_BYTE_GLYPHS = Array.from({ length: 128 }, (_, offset) => {
  const byte = offset + 128
  const glyphs = new Set([String.fromCharCode(byte)])
  for (const encoding of ['windows-1250', 'windows-1252', 'windows-1253', 'windows-1254']) {
    const glyph = new TextDecoder(encoding).decode(Uint8Array.of(byte))
    if (glyph !== '\uFFFD') glyphs.add(glyph)
  }
  return `[${[...glyphs].join('')}]`
})

function repairTitleBytes(title: string, source: string): string {
  const sourceChars = new Set(source)
  const repairs = new Map<number, { char: string; length: number } | null>()
  // A model can mix code pages within one character and mangle only part of a title.
  // Build matches from source characters so an arbitrary byte sequence cannot invent text.
  for (const char of sourceChars) {
    if (char.charCodeAt(0) < 128) continue
    const spelling = Buffer.from(char)
    const pattern = new RegExp(Array.from(spelling, (byte) => TITLE_BYTE_GLYPHS[byte - 128]).join(''), 'gu')
    for (const match of title.matchAll(pattern)) {
      if (source.includes(match[0])) continue
      const index = match.index
      repairs.set(index, repairs.has(index) ? null : { char, length: match[0].length })
    }
  }
  if (!repairs.size) return title
  let fixed = ''
  for (let index = 0; index < title.length;) {
    const repair = repairs.get(index)
    if (repair === null) return ''
    fixed += repair?.char ?? title.charAt(index)
    index += repair?.length ?? 1
  }
  // Once a repair establishes corruption, reject unexplained non-ASCII letter or symbol residue.
  for (const char of fixed) {
    if (char.charCodeAt(0) >= 128 && !sourceChars.has(char) && /[\p{L}\p{S}]/u.test(char)) return ''
  }
  return fixed
}

// TAL-2550 (Hermes WebUI exp-v0.52.711): reasoning a model leaks into its reply instead of a title.
const REASONING_TAGS = 'think|thinking|thought|reasoning|analysis'
const LEADING_REASONING_BLOCK = new RegExp(`^\\s*<(${REASONING_TAGS})\\b[^>]*>[\\s\\S]*?</\\1>\\s*`, 'i')
const REASONING_LEAD = /^(?:(?:well|so|hmm+|ok|okay),?\s+)?(?:maybe|perhaps|possibly|probably|i\s+(?:think|guess|suppose|believe|would|recommend|suggest)|i['’]d\s|let['’]s\s+go\s+with|how\s+about|what\s+about|my\s+pick|something\s+like|a\s+good\s+title|the\s+(?:best|final)\s+title|title\s+should)\b/i
const REASONING_LEFTOVER = new RegExp(`</?(?:${REASONING_TAGS})\\b|["']title["']\\s*:|^\\{`, 'i')

/** The title of a reply that is exactly a `{"title": ...}` object, optionally in a json fence; any other reply unchanged. */
function titleFromJson(text: string): string {
  const s = text.trim()
  const body = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s)?.[1] ?? s
  if (!body.startsWith('{')) return text
  try {
    const parsed: unknown = JSON.parse(body)
    if (isDict(parsed) && Object.keys(parsed).length === 1 && typeof parsed.title === 'string') return parsed.title
  } catch { /* a cut or malformed object stays and is rejected as a fragment */ }
  return text
}

/** Judges fresh replies only, so a saved title is never renamed by these rules. */
const looksLikeLeakedReasoning = (title: string): boolean => REASONING_LEAD.test(title) || REASONING_LEFTOVER.test(title)

export function sanitizeGeneratedTitle(text: unknown, userText: string, assistantText: string): string {
  let s = stripThinkingMarkup(titleFromJson(str(text).replace(LEADING_REASONING_BLOCK, '')), false)
  s = s.replace(/^\s*(?:[*_`~]+\s*)?(?:session\s+title|title)\s*:\s*(?:[*_`~]+\s*)?/i, '')
  s = s.replace(/^\s*title\s*:\s*/i, '')
  s = repairTitleBytes(s, `${userText}\n${assistantText}`)
  s = s.replace(/^[\s"'`*_~]+|[\s"'`*_~]+$/g, '')
  s = s.split(/\s+/).join(' ').trim()
  if (isBadNewTitle(s) || isAnswerShaped(s) || looksLikeLeakedReasoning(s)) return ''
  return s.slice(0, GENERATED_TITLE_MAX_CHARS)
}

/** TAL-1885: a vetoed turn gives a title nothing. Its user row holds text no model may read, and its reply belongs to no prompt the title may name. */
function withoutWithheldTurns(messages: unknown[]): unknown[] {
  let withheld = false
  return messages.filter((m) => {
    if (isDict(m) && m.role === 'user') withheld = withheldPromptText(m) !== null
    return !withheld
  })
}

type Row = Record<string, unknown>
/** The exchange's user and assistant text, and the user row they came from, whose pasted text `titleExchange` adds. */
export type ExchangeSnippets = [string, string, Row | null]

/** TAL-2364: the first `text/*` file a user row attaches: from its `attachments`, else from the attached-files line a state.db prompt carries. */
export function attachedTextPath(row: Row): string | null {
  const listed = (Array.isArray(row.attachments) ? row.attachments : []).filter(isDict).map((a) => ({ path: str(a.path).trim(), mime: str(a.mime) })).filter((a) => a.path)
  const files = listed.length ? listed : (attachedFilesNamed(messageText(row.content))?.split(', ').map((path) => ({ path: path.replace(/\\(.)/g, '$1'), mime: '' })) ?? [])
  return files.find((f) => (f.mime || guessMime(f.path)).startsWith('text/'))?.path ?? null
}

const titleUserText = (row: Row): string => stripThinkingMarkup(userPromptText(splitImageNotes(messageText(row.content)).text))

/** TAL-3130: a message just sent, before any reply, as the exchange the on-send title reads. */
export function sentMessageSnippets(row: Row): ExchangeSnippets {
  return [titleUserText(row).slice(0, TITLE_CONTEXT_CHARS), '', row]
}

/** `scanPastConsecutiveUsers` keeps scanning past queued opening user rows to the first complete pair (manual regenerate, #7543). */
export function firstExchangeSnippets(messages: unknown[], opts: { scanPastConsecutiveUsers?: boolean } = {}): ExchangeSnippets {
  let opener: Row | null = null
  let user = ''
  let asst = ''
  for (const m of withoutWithheldTurns(messages)) {
    if (!m || typeof m !== 'object') continue
    const row = m as Row
    if (row.role === 'user') {
      const candidate = titleUserText(row)
      // A row with only a pasted text file still opens the exchange (TAL-2364).
      const opens = Boolean(candidate) || attachedTextPath(row) !== null
      if (opens && !opener) { opener = row; user = candidate } else if (opener && opens && !opts.scanPastConsecutiveUsers) break
    } else if (row.role === 'assistant' && opener) {
      const candidate = messageText(row.content)
      if (row.tool_calls && (!candidate || isBadNewTitle(candidate))) continue
      if (candidate) asst = candidate
    }
    if (opener && asst) break
  }
  return [user.slice(0, TITLE_CONTEXT_CHARS), asst.slice(0, TITLE_CONTEXT_CHARS), opener]
}

/**
 * TAL-2364: the title's user text: what was typed, then the first 1,000 characters of the row's first text file (a long
 * paste), read through the upload store. Only the session's own uploads are read; the agent prompt and transcript never
 * see it. An unreadable file adds nothing.
 */
export async function titleExchange(blobs: BlobStore, sessionId: string, [typed, assistant, opener]: ExchangeSnippets): Promise<[string, string]> {
  const path = opener ? attachedTextPath(opener) : null
  const key = path ? blobKeyForPath(blobs.attachmentRoot(), resolvePathLikePython(path)) : null
  let paste = ''
  if (key?.startsWith(attachmentPrefix(sessionId))) {
    try {
      // Four bytes hold any UTF-8 character, so this range holds 1,000 whole ones; `stream` drops a cut trailing one.
      const got = await blobs.get(key, { start: 0, end: PASTE_TITLE_CHARS * 4 - 1 })
      const chunks: Buffer[] = []
      for await (const chunk of got?.body ?? []) chunks.push(chunk as Buffer)
      paste = Array.from(new TextDecoder().decode(Buffer.concat(chunks), { stream: true })).slice(0, PASTE_TITLE_CHARS).join('').trim()
    } catch { /* an unreadable paste titles from the typed text alone */ }
  }
  return [[typed, paste].filter(Boolean).join('\n\n'), assistant]
}

/** Python `_latest_exchange_snippets`: the last complete user+assistant pair, walking backwards. */
export function latestExchangeSnippets(messages: unknown[]): ExchangeSnippets {
  let opener: Row | null = null
  let user = ''
  let asst = ''
  for (const m of withoutWithheldTurns(messages).reverse()) {
    if (!m || typeof m !== 'object') continue
    const row = m as Row
    if (row.role === 'assistant' && !asst) {
      const candidate = messageText(row.content)
      if (row.tool_calls && (!candidate || isBadNewTitle(candidate))) continue
      if (candidate) asst = candidate
    } else if (row.role === 'user') {
      const candidate = titleUserText(row)
      if (!candidate && attachedTextPath(row) === null) { opener = null; user = ''; asst = ''; break }
      if (!opener) { opener = row; user = candidate }
      if (asst) break
    }
  }
  return [user.slice(0, TITLE_CONTEXT_CHARS), asst.slice(0, TITLE_CONTEXT_CHARS), opener]
}

/** Python `_count_exchanges`: user rows with text. */
export function countExchanges(messages: unknown[]): number {
  return messages.filter((m) => m && typeof m === 'object' && (m as Record<string, unknown>).role === 'user' && messageText((m as Record<string, unknown>).content).trim()).length
}

export function titlePrompts(userText: string, assistantText: string): [string, string[]] {
  const userContext = userText.slice(0, TITLE_CONTEXT_CHARS)
  let qa = `User request:\n${userContext}`
  const assistantContext = assistantText.trim()
  const budget = TITLE_CONTEXT_CHARS - userContext.length
  if (assistantContext && budget > 0) qa += `\n\nAssistant context (use only to clarify vague references or concrete terminology):\n${assistantContext.slice(0, budget)}`
  const prompts = [
    'Generate a title that will help the user recognize this conversation weeks later.\nBefore answering, silently identify:\n- Subject: What system, feature, question, or problem is this really about?\n- Outcome: What does the user want to understand or change?\n- Incidental instructions: What only describes how the work should be performed?\nTitle the subject and desired outcome. Discard incidental instructions.\n'
      + `Return only the title, using 3-8 words and no more than ${String(GENERATED_TITLE_MAX_CHARS)} characters.\nUse a compact noun phrase or clear action phrase.\nPrefer the user's explicit goal.\nUse assistant context only to resolve vague references or identify concrete terminology.\nDo not turn one assistant finding into the conversation's subject.\nCapture the umbrella goal when several symptoms or steps are listed.\nIgnore models, tools, agents, output formats, plans, tests, commits, and workflow status unless they are the actual topic.\nFor research, name the question domain rather than the research process.\nPreserve useful identifiers such as ticket numbers.\nDo not claim completion or copy and truncate the user's message.\nDo not use markdown, quotes, labels, or trailing punctuation.`,
    `Rewrite the user request as a durable conversation title.\nIdentify the real subject and desired outcome, ignoring incidental workflow instructions.\nPrefer the user's explicit goal; use assistant context only to clarify concrete terminology.\nReturn only a 3-8 word title of no more than ${String(GENERATED_TITLE_MAX_CHARS)} characters.\nDo not use markdown, labels, completion status, or meta commentary.`,
  ]
  return [qa, prompts]
}

const STOP_EN = new Set(['the', 'this', 'that', 'with', 'from', 'into', 'just', 'reply', 'please', 'need', 'needs', 'want', 'wants', 'user', 'assistant', 'could', 'would', 'should', 'about', 'there', 'here', 'test', 'testing', 'title', 'summary'])

/** Python `_fallback_title_from_exchange` (keyword rules kept, named-topic branch reduced). */
export function fallbackTitleFromExchange(userText: string, assistantText: string): string | null {
  const user = stripWorkspacePrefix(userText.trim()).split(/\s+/).join(' ').trim()
  if (!user) return null
  const asst = stripThinkingMarkup(assistantText).split(/\s+/).join(' ').trim()
  const combined = `${user} ${asst}`.trim().toLowerCase()
  const combinedRaw = `${user} ${asst}`.trim()
  const named = /"([^"\n]{2,24})"/.exec(combinedRaw)?.[1] ?? /“([^”\n]{2,24})”/.exec(combinedRaw)?.[1] ?? ''
  const timeish = ['time', 'schedule', 'efficiency', 'manage', 'fitness', 'singing', 'calligraphy'].some((k) => combined.includes(k))
  const aiish = ['hermes', 'codex', 'ai'].some((k) => combined.includes(k))
  if (named.trim()) {
    const topic = named.trim()
    if (!/[A-Za-z]/.test(topic)) return timeish ? 'Time management discussion' : aiish ? 'AI productivity discussion' : 'Conversation topic'
    if (timeish) return `${topic} time management`
    if (aiish) return `${topic} AI productivity`
    return `${topic} discussion`
  }
  if (['title', 'session title'].some((k) => combined.includes(k)) && ['summary', 'summar', 'short title'].some((k) => combined.includes(k))) {
    return ['test', 'ok', 'reply ok'].some((k) => combined.includes(k)) ? 'Session title auto-summary test' : 'Session title auto-summary'
  }
  if (['clarify', 'clarification'].some((k) => combined.includes(k)) && ['dialog', 'card'].some((k) => combined.includes(k))) return 'Clarify dialog card'
  if (['issue', 'github', 'pr'].some((k) => combined.includes(k)) && ['triage', 'bug', 'review'].some((k) => combined.includes(k))) return 'GitHub Issue Triage'
  const head = (user.split(/[.!?\n]/)[0] ?? '').trim()
  if (!head) return null
  const tokens = head.match(/[A-Za-z0-9À-ÖØ-öø-ÿ][A-Za-z0-9À-ÖØ-öø-ÿ_./+-]*/g) ?? []
  if (!tokens.length) return 'Conversation topic'
  const picked: string[] = []
  for (const tok of tokens) {
    const lower = tok.toLowerCase()
    if (STOP_EN.has(lower) || lower.length < 3) continue
    if (!picked.includes(tok)) picked.push(tok)
    if (picked.length >= 4) break
  }
  return picked.length ? picked.join(' ').slice(0, GENERATED_TITLE_MAX_CHARS) : 'Conversation topic'
}

export const isGenericFallbackTitle = (title: string): boolean => title.trim().toLowerCase() === 'conversation topic'

const TITLE_FAILURE_REASONS = new Map(Object.entries({
  empty_user_message: 'There is no message to title yet.',
  empty_assistant_message: 'There is no reply to title yet.',
  llm_error_aux: 'The title model could not be reached.',
  llm_empty_aux: 'The title model returned no title.',
  llm_invalid_aux: 'The title model did not return a usable title.',
  llm_language_mismatch_aux: 'The generated title was not in the conversation’s language.',
  read_only: 'This conversation is read-only.',
}))

/** TAL-1024: the readable reason a failed regenerate shows; the raw status stays in the server log. */
export const titleFailureReason = (status: string): string => TITLE_FAILURE_REASONS.get(status) ?? 'No better title could be generated.'

// ── language drift (Python `_title_language_mismatch`) ───────────────────────

const GERMAN_MARKERS = new Set(['warum', 'werden', 'wird', 'wurde', 'hier', 'nicht', 'mehr', 'alte', 'alten', 'bilder', 'angezeigt', 'prüfe', 'ich', 'und', 'oder', 'mit', 'für', 'von', 'zu', 'ist', 'sind', 'bitte', 'kannst'])
const ENGLISH_MARKERS = new Set(['old', 'image', 'display', 'issue', 'problem', 'discussion', 'conversation', 'session', 'title', 'fix', 'bug', 'attachment', 'attachments', 'context'])

function detectTitleLanguage(text: string): string {
  const s = oneLine(text).toLowerCase()
  if (!s) return ''
  const hits = (s.match(/[A-Za-zÀ-ÖØ-öø-ÿ]+/g) ?? []).filter((tok) => GERMAN_MARKERS.has(tok)).length
  return /[äöüß]/.test(s) || hits >= 3 ? 'de' : ''
}

function scriptCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const ch of text) {
    if (!/\p{L}/u.test(ch)) continue
    const o = ch.codePointAt(0) ?? 0
    let bucket: string
    if ((o >= 0x41 && o <= 0x24f) || (o >= 0x1e00 && o <= 0x1eff)) bucket = 'latin'
    else if ((o >= 0x4e00 && o <= 0x9fff) || (o >= 0x3400 && o <= 0x4dbf) || (o >= 0x3040 && o <= 0x30ff) || (o >= 0xac00 && o <= 0xd7a3) || (o >= 0x1100 && o <= 0x11ff)) bucket = 'cjk'
    else if (o >= 0x400 && o <= 0x4ff) bucket = 'cyrillic'
    else if ((o >= 0x600 && o <= 0x6ff) || (o >= 0x750 && o <= 0x77f)) bucket = 'arabic'
    else if (o >= 0x590 && o <= 0x5ff) bucket = 'hebrew'
    else if (o >= 0x370 && o <= 0x3ff) bucket = 'greek'
    else if (o >= 0x900 && o <= 0x97f) bucket = 'devanagari'
    else continue
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1)
  }
  return counts
}

function dominantScript(text: string): string {
  const counts = scriptCounts(text)
  let total = 0
  let top = ''
  let topN = 0
  for (const [script, n] of counts) { total += n; if (n > topN) { top = script; topN = n } }
  if (total < 2) return ''
  return topN / total >= 0.6 ? top : ''
}

/** Reject titles whose script or language clearly diverges from the conversation start. */
export function titleLanguageMismatch(userText: string, title: string): boolean {
  const candidate = title.trim()
  if (!candidate) return false
  const userScript = dominantScript(userText)
  if (userScript) {
    const counts = scriptCounts(candidate)
    let total = 0
    for (const n of counts.values()) total += n
    if (total >= 2) for (const [script, n] of counts) if (script !== userScript && n >= 2 && n / total >= 0.35) return true
  }
  if (detectTitleLanguage(userText) !== 'de') return false
  const lower = candidate.toLowerCase()
  if (detectTitleLanguage(lower) === 'de') return false
  const hits = (lower.match(/[a-z]+/g) ?? []).filter((tok) => ENGLISH_MARKERS.has(tok)).length
  return hits >= 2
}

/** A source name without its trailing ` session` (`Tui Session` → `tui`). */
export function normalizeSourceName(value: unknown): string {
  let source = str(value).trim().toLowerCase()
  if (source.endsWith(' session')) source = source.slice(0, -' session'.length).trim()
  return source
}

/** A title the CLI row got by default (`Cli Session`, `Tui Session`, ...), which title generation may replace. */
export function looksLikeDefaultCliTitle(row: Record<string, unknown>): boolean {
  const title = str(row.title).trim().toLowerCase()
  if (!title || title === 'untitled' || title === 'cli' || title === 'cli session') return true
  const candidates = new Set([row.source, row.session_source, row.source_tag, row.raw_source, row.source_label].map(normalizeSourceName).filter(Boolean))
  candidates.add('cli')
  return [...candidates].some((c) => title === `${c} session`)
}
