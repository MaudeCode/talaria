/**
 * TAL-310: the source family clients file a session under. Every session payload ships it as `source_kind` and
 * `is_messaging_session` (`withSessionWireFlags`), so clients never scan source markers themselves.
 */
import { BUILTIN_SIDEBAR_SOURCE_IDS, CUSTOM_SIDEBAR_SOURCE_ID_RE, type BuiltinSidebarSourceId, type CustomSidebarSourceId, type SidebarSourceId } from '@maudecode/talaria-web-contracts'
import { str } from '../util.js'

type Row = Record<string, unknown>

/**
 * Every messaging platform the Agent's gateway can own a session for; the only such list in the server. The generic
 * `messaging` marker is not a platform: the gateway dedupe falls back to it for rows with no source at all.
 */
export const MESSAGING_SOURCES = new Set([
  'bluebubbles', 'dingtalk', 'feishu', 'qqbot', 'yuanbao', 'whatsapp_cloud',
  'discord', 'email', 'imessage', 'irc', 'line', 'matrix', 'mattermost', 'signal', 'slack', 'sms', 'teams',
  'telegram', 'twilio', 'webex', 'wecom', 'wecom_callback', 'weixin', 'whatsapp',
  // TAL-945: plugin-registered gateway transports (chat, push and agent-to-agent alike all enter the session pipeline).
  'imsg', 'photon', 'google_chat', 'googlechat', 'simplex', 'buzz', 'raft', 'ntfy', 'a2a', 'homeassistant',
])

export const SOURCE_KINDS = ['webui', 'cli', 'messaging', 'cron', 'webhook', 'subagent', 'claude_code', 'kanban', 'api', 'other'] as const
export type SourceKind = (typeof SOURCE_KINDS)[number]

/** Interactive Agent front ends; the only such list in the server. Their rows get the CLI treatment (`isCliSessionRow`). */
export const INTERACTIVE_SOURCES = new Set(['acp', 'cli', 'desktop', 'tui'])

/** The interactive front ends and the external-agent bridge. */
const CLI_MARKERS = new Set([...INTERACTIVE_SOURCES, 'external_agent', 'external-agent'])

/**
 * TAL-3120: built-in raw `sessions.source` names excluded from custom-source discovery. Every other non-empty
 * `sessions.source` matching `CUSTOM_SIDEBAR_SOURCE_ID_RE` is discovered as `source:<raw>`.
 */
export const BUILTIN_RAW_SOURCE_NAMES: ReadonlySet<string> = new Set([
  'webui', 'fork', 'subagent', 'unknown', 'claude_code', 'cron', 'webhook', 'kanban',
  'api', 'api_server', 'messaging', 'external_agent', 'external-agent',
  ...INTERACTIVE_SOURCES,
  ...MESSAGING_SOURCES,
])

/** TAL-3120: raw `sessions.source` values belonging to each interactive built-in when queried in its own grouped window. */
export const BUILTIN_GROUP_RAW_SOURCES: Readonly<Record<'cli' | 'messaging', ReadonlySet<string>>> = {
  cli: new Set([...INTERACTIVE_SOURCES, 'api', 'api_server', 'external_agent', 'external-agent']),
  messaging: new Set(['messaging', ...MESSAGING_SOURCES]),
}

const BUILTIN_SIDEBAR_SOURCE_ID_SET: ReadonlySet<string> = new Set(BUILTIN_SIDEBAR_SOURCE_IDS)

/** TAL-3120: normalized custom `sessions.source` string, or null when built-in, blank, or invalid. */
export function normalizeCustomSourceRaw(raw: unknown): string | null {
  const value = str(raw).trim().toLowerCase()
  if (!value || BUILTIN_RAW_SOURCE_NAMES.has(value)) return null
  return CUSTOM_SIDEBAR_SOURCE_ID_RE.test(`source:${value}`) ? value : null
}

/** TAL-3120: canonical `source:<raw>` id for a non-built-in source, or null. */
export function customSourceId(raw: unknown): CustomSidebarSourceId | null {
  const normalized = normalizeCustomSourceRaw(raw)
  return normalized ? `source:${normalized}` : null
}

export function isBuiltinSidebarSourceId(id: unknown): id is BuiltinSidebarSourceId {
  return typeof id === 'string' && BUILTIN_SIDEBAR_SOURCE_ID_SET.has(id)
}

export function isValidSidebarSourceId(id: unknown): id is SidebarSourceId {
  if (isBuiltinSidebarSourceId(id)) return true
  if (typeof id !== 'string' || !CUSTOM_SIDEBAR_SOURCE_ID_RE.test(id)) return false
  return normalizeCustomSourceRaw(id.slice('source:'.length)) !== null
}

/** TAL-3120: map a normalized `state.db` `sessions.source` string to its built-in outside-source id, or null. */
export function builtinSourceIdFromRaw(raw: unknown): BuiltinSidebarSourceId | null {
  const value = str(raw).trim().toLowerCase()
  if (!value) return null
  if (value === 'claude_code') return 'claude_code'
  if (value === 'cron') return 'cron'
  if (value === 'webhook') return 'webhook'
  if (value === 'kanban') return 'kanban'
  if (value === 'messaging' || MESSAGING_SOURCES.has(value)) return 'messaging'
  if (BUILTIN_GROUP_RAW_SOURCES.cli.has(value)) return 'cli'
  return null
}

const lower = (v: unknown): string => str(v).trim().toLowerCase()

/**
 * The session's source family, first match wins:
 * 1. the first present of `session_source` / `raw_source` / `source_tag` is `webui` or `fork` (a WebUI-born session,
 *    whatever a stale `is_cli_session` says);
 * 2. `subagent` on any marker (never parent linkage alone, which forks and compression continuations share);
 * 3. `claude_code` on `source_tag` / `raw_source`;
 * 4. `cron` on any marker or a `cron_` session id (a scheduled run stays cron whatever channel it delivers to);
 * 5. `messaging` as `session_source`, or the first present of `raw_source` / `source_tag` is `messaging` or a
 *    messaging platform; then `webhook`, `kanban`, `api` / `api_server` on any marker;
 * 6. `is_cli_session`, or a CLI marker (`INTERACTIVE_SOURCES`, `external_agent`);
 * 7. no marker at all is a WebUI session; an unrecognised marker is `other`.
 */
export function sourceKind(row: Row): SourceKind {
  const markers = [row.session_source, row.source_tag, row.raw_source, row.source_label].map(lower).filter(Boolean)
  const owner = [row.session_source, row.raw_source, row.source_tag].map(lower).find(Boolean)
  if (owner === 'webui' || owner === 'fork') return 'webui'
  if (markers.includes('subagent')) return 'subagent'
  if ([row.source_tag, row.raw_source].map(lower).includes('claude_code')) return 'claude_code'
  if (markers.includes('cron') || lower(row.session_id).startsWith('cron_')) return 'cron'
  const platform = [row.raw_source, row.source_tag].map(lower).find(Boolean)
  if (lower(row.session_source) === 'messaging' || platform === 'messaging' || (platform && MESSAGING_SOURCES.has(platform))) return 'messaging'
  if (markers.includes('webhook')) return 'webhook'
  if (markers.includes('kanban')) return 'kanban'
  if (markers.includes('api') || markers.includes('api_server')) return 'api'
  if (row.is_cli_session === true || markers.some((m) => CLI_MARKERS.has(m))) return 'cli'
  return markers.length ? 'other' : 'webui'
}

/** The imports an orphan prune may reconcile (TAL-590): CLI (Desktop included, TAL-1562) and API-server sessions. */
export function isOrphanPrunableSource(row: Row): boolean {
  const kind = sourceKind(row)
  return kind === 'cli' || kind === 'api'
}
