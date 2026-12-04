import { createHash } from 'node:crypto'
import { ACTIVITY_TOOL_MAX, type ActivityTool, type ApprovalTool, FileExcerptLineSchema, type RedactionPolicy, SearchMatchSchema, TurnUsageSchema } from '@maudecode/talaria-web-contracts'
import { channel } from 'node:diagnostics_channel'
import { str } from './util.js'
import { diffHunks } from './text/diff.js'
import { isRasterDataUri } from './raster-image.js'
import { displaySetting } from './sessions/display-settings.js'
import { codeExcerpt, gutterLines, gutterText, hiddenLookup, rawToolName, snapshotArgs, startedProcessId, toolArgs, toolDisplay, toolName, withResultFocusPaths } from './sessions/tool-display.js'
import { maskTypedBrowserText, typesIntoPage } from './redact-browser-input.js'
import { cappedFields, codexCommentary, hasNativeImages, isDict, messageText, normalizeAssistantDisplay, normalizeUserDisplay, toolFields, TOOL_ARG_CONTENT_CAP, withoutImageData, withoutReasoningParts } from './sessions/merge.js'
import { REASONING_FIELDS } from './sessions/reasoning-display.js'
import { stripAttachedFilesMarker } from './sessions/session.js'
import { kindDisplay } from './sessions/transcript-row.js'

// Supported work instrumentation carries counts only, never transcript text or credentials.
const assignmentScan = channel('talaria.redaction.assignment-scan')
/**
 * Credential redaction and the public session projection (Python
 * `api/helpers.py`). API responses are a hard boundary: transcript-bearing
 * fields are masked with the local pattern set, and private replay aliases
 * are stripped at their schema positions. The Agent's redactor
 * (`agent/redact.py`, `redact_sensitive_text(force=True)`) is not consulted
 * at runtime; its pattern families are ported here and held to parity by
 * the `Agent redactor parity` tests.
 */

const VENDOR_TOKEN_RULES = [
  ['AQ.', String.raw`AQ\.[A-Za-z0-9_-]{40,}`],
  ['ya29.', String.raw`ya29\.(?:[a-z]\.)?[A-Za-z0-9_-]{20,}`],
  ['GOCSPX-', 'GOCSPX-[A-Za-z0-9_-]{8,}'],
  ['1//0', '1//0[A-Za-z0-9_-]{20,}'],
  ['glsa_', 'glsa_[A-Za-z0-9]{10,}(?:_[A-Fa-f0-9]{8})?'],
  ['glc_eyJ', 'glc_eyJ[A-Za-z0-9+/]{29,}={0,3}'],
] as const

const CRED_RE = new RegExp(
  '(?<![A-Za-z0-9])(' +
    'sk-[A-Za-z0-9_-]{10,}' +
    '|ctx7sk-[A-Za-z0-9_-]{10,}' +
    '|ghp_[A-Za-z0-9]{10,}' +
    '|github_pat_[A-Za-z0-9_]{10,}' +
    '|gho_[A-Za-z0-9]{10,}' +
    '|ghu_[A-Za-z0-9]{10,}' +
    '|ghs_[A-Za-z0-9]{10,}' +
    '|ghr_[A-Za-z0-9]{10,}' +
    '|xapp-\\d+-[A-Za-z0-9-]{10,}' +
    '|xox[baprs]-[A-Za-z0-9-]{10,}' +
    '|AIza[A-Za-z0-9_-]{30,}' +
    '|pplx-[A-Za-z0-9]{10,}' +
    '|fal_[A-Za-z0-9_-]{10,}' +
    '|fc-[A-Za-z0-9]{10,}' +
    '|bb_live_[A-Za-z0-9_-]{10,}' +
    '|gAAAA[A-Za-z0-9_=-]{20,}' +
    '|(?:AKIA|ASIA)[A-Z0-9]{16}' +
    '|sk_live_[A-Za-z0-9]{10,}' +
    '|sk_test_[A-Za-z0-9]{10,}' +
    '|rk_live_[A-Za-z0-9]{10,}' +
    '|SG\\.[A-Za-z0-9_-]{10,}(?:\\.[A-Za-z0-9_-]{10,})?' +
    '|' + VENDOR_TOKEN_RULES.map(([, pattern]) => pattern).join('|') +
    '|hf_[A-Za-z0-9]{10,}' +
    '|r8_[A-Za-z0-9]{10,}' +
    '|npm_[A-Za-z0-9]{10,}' +
    '|pypi-[A-Za-z0-9_-]{10,}' +
    '|dop_v1_[A-Za-z0-9]{10,}' +
    '|doo_v1_[A-Za-z0-9]{10,}' +
    '|am_[A-Za-z0-9_-]{10,}' +
    '|sk_[A-Za-z0-9_]{10,}' +
    '|tvly-[A-Za-z0-9]{10,}' +
    '|exa_[A-Za-z0-9]{10,}' +
    '|gsk_[A-Za-z0-9]{10,}' +
    '|syt_[A-Za-z0-9]{10,}' +
    '|retaindb_[A-Za-z0-9]{10,}' +
    '|hsk-[A-Za-z0-9]{10,}' +
    '|mem0_[A-Za-z0-9]{10,}' +
    '|brv_[A-Za-z0-9]{10,}' +
    '|xai-[A-Za-z0-9]{30,}' +
    '|ntn_[A-Za-z0-9]{10,}' +
    '|fw[-_][A-Za-z0-9]{30,}' +
    '|fpk_[A-Za-z0-9]{30,}' +
    '|(?:glpat|gloas|gldt|glcbt|glptt|glft|glimt|glagent|glsoat|glffct|glwt)-[A-Za-z0-9_-]{10,}' +
    '|glrtr?-[A-Za-z0-9_.-]{10,}' +
    '|GR1348941[A-Za-z0-9_-]{10,}' +
    '|pk-lf-[A-Za-z0-9-]{8,}' +
    ')(?![A-Za-z0-9_-])',
  'g',
)
// Decode the first segment to distinguish a Discord snowflake from a dotted identifier.
const DISCORD_ID_START = String.raw`[MNO][A-Za-z0-9_-]{22,27}\.`
const DISCORD_ID_MARKER_RE = new RegExp(DISCORD_ID_START)
const DISCORD_TAIL = String.raw`(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])`
const DISCORD_ID_RE = new RegExp(String.raw`(?=(${DISCORD_ID_START}[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,})${DISCORD_TAIL})`, 'g')
const DISCORD_MFA_RE = new RegExp(String.raw`(?:(?<![A-Za-z0-9_.-])|(?<=\\[nrtbf]|\\x[\da-fA-F]{2}|%[\da-fA-F]{2}|\\u[\da-fA-F]{4}|(?:\x1b|\\x1b|\\033|\\e)\[[\d;]{0,16}m))mfa\.[A-Za-z0-9_-]{84}${DISCORD_TAIL}`, 'g')

function redactDiscordTokens(text: string): string {
  const spans: [number, number, string][] = []
  for (const match of text.matchAll(DISCORD_ID_RE)) {
    const token = match[1]!
    const snowflake = Buffer.from(token.slice(0, token.indexOf('.')), 'base64url').toString('latin1')
    if (/^\d{17,20}$/.test(snowflake)) spans.push([match.index, match.index + token.length, token])
  }
  for (const match of text.matchAll(DISCORD_MFA_RE)) spans.push([match.index, match.index + match[0].length, match[0]])
  return maskSpans(text, spans, mask)
}

// Keep public webhook IDs and hide the path credential or Teams workflow signature.
const WEBHOOK_HOST_END = String.raw`\.?(?::\d+)?/`
const WEBHOOK_RE = new RegExp([
  String.raw`(https?://hooks\.slack(?:-gov)?\.com${WEBHOOK_HOST_END}workflows/[A-Z0-9]+/[A-Z0-9]+/\d+/)([A-Za-z0-9]{8,})`,
  String.raw`(https?://hooks\.slack(?:-gov)?\.com${WEBHOOK_HOST_END}(?:services|workflows|triggers)/[A-Z0-9]+/[A-Z0-9]+/)(?!\d+/)([A-Za-z0-9]{8,})`,
  String.raw`(https?://(?:canary\.|ptb\.|www\.)?discord(?:app)?\.com${WEBHOOK_HOST_END}api/(?:v\d+/)?webhooks/\d+/)([\w-]{8,})`,
  String.raw`(https?://(?:[A-Za-z0-9.-]+\.)?(?:webhook\.office\.com${WEBHOOK_HOST_END}webhookb2|outlook\.office\.com${WEBHOOK_HOST_END}webhook)/)([\w@/%+=-]{8,})`,
  String.raw`(https?://[A-Za-z0-9.-]+\.(?:logic\.azure\.com|api\.powerplatform\.com)${WEBHOOK_HOST_END}(?:[^\s?#"'<>/]{1,128}/){0,8}workflows/[^\s?#"'<>]{1,512}?\?(?:[^\s#"'<>]{0,1024}?&)?sig=)([A-Za-z0-9_%-]{8,})`,
].join('|'), 'gi')

function redactWebhookUrls(text: string): string {
  return text.replace(WEBHOOK_RE, (whole, ...groups: unknown[]) => {
    const prefix = groups.slice(0, -2).find((group): group is string => typeof group === 'string')
    return prefix === undefined ? whole : prefix + '***'
  })
}

/** One `name=value` auth parameter: an escaped-quoted, quoted or bare value. */
const AUTH_PARAM = String.raw`[A-Za-z0-9_-]+=(?:\\"(?:[^"\\\r\n]|\\[^"])*\\"|"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|[^\s,"'\\]*)`
/**
 * The credential of an `Authorization:` header, after an optional scheme token read whole (`Bearer`, `ApiKey`,
 * `AWS4-HMAC-SHA256`, `Custom_Scheme`, `2FA`, ...; RFC 7235 token characters other than the shell's quotes; an
 * all-asterisk word is a mask, not a scheme).
 * A parameterized credential (`Digest username="bob", response="..."`, `Credential=..., Signature=...`) is masked whole.
 */
const AUTH_HDR_RE = new RegExp(String.raw`(Authorization:\s*(?:(?!\*+\s)[A-Za-z0-9!#$%&*+.^_|~-]+\s+(?=[^\s,\])]))?)(${AUTH_PARAM}(?:\s*,\s*${AUTH_PARAM})*|[^\s,\])][^\s'",\])]*)`, 'gi')
/** A JSON Web Token anywhere (`eyJ<header>.<payload>.<signature>`), or its header alone or with its payload. */
const JWT_RE = /\beyJ(?:[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}|[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_=-]{4,}){0,2})/g
/**
 * What a `hermes webapp` sign-in link carries: the browser credential after `hermes-session=` or the one-use ticket of a
 * `/webapp/launch` link. Both are URL-safe base64; the 20-character floor leaves placeholders and code (`${token}`).
 */
const WEBAPP_LINK_CREDENTIAL_RE = /((?<![A-Za-z0-9_-])hermes-session=|\/webapp\/launch#(?:[^\s#]*?&)?ticket=)[A-Za-z0-9_-]{20,}/g
/** A bearer credential in any header or text (`X-Auth: Bearer ...`); `AUTH_HDR_RE` owns the `Authorization:` header. */
const BEARER_RE = /((?<!Authorization:\s{0,8})\bBearer\s+)([^\s,\])][^\s'",\])]*)/gi
/** One shell-quoted piece, which may span lines: `'...'`, `"..."` (with backslash escapes), bash `$'...'` / `$"..."`, or JSON escaped inside a shell string (`\"...\"`). */
const QUOTED = String.raw`\$?'[^']*'|\$?"(?:[^"\\]|\\[\s\S])*"|\\"(?:[^"\\]|\\[^"])*\\"`
const SHELL_WORD_BOUNDARY_RE = /[\s&;|<>()]/
const SHELL_COMPOSITION_RE = /["'\\$`]/
/** A `"` / `'` not escaped by an odd run of backslashes. */
const UNESCAPED_QUOTE_RE = [/(?:^|[^\\])(?:\\\\)*"/, /(?:^|[^\\])(?:\\\\)*'/] as const
/** A quoted value's delimiters and content, or null for a bare value. */
function splitQuoted(value: string): { open: string; inner: string; close: string } | null {
  const m = /^(\$?(?:\\"|"|'))([\s\S]*?)(\\"|"|')$/.exec(value)
  if (!m || m[1]!.replace('$', '') !== m[3]) return null
  const [, open = '', inner = '', close = ''] = m
  // One piece only: its own delimiter never appears unescaped inside (`'bob':'pw'` is two pieces). A plain `'…'` has no
  // escapes; `"…"` and `$'…'` escape with a backslash; escaped JSON (`\"…\"`) is left to its scanner.
  if (open === "'" && inner.includes("'")) return null
  if ((open === '"' || open === '$"' || open === "$'") && UNESCAPED_QUOTE_RE[close === "'" ? 1 : 0].test(inner)) return null
  return { open, inner, close }
}
/**
 * A `Cookie:` / `Set-Cookie:` header's whole value (session cookies are credentials), up to the quote that encloses the
 * header (`-H 'Cookie: a="b c"'`, `-H "Cookie: a=\"b c\""`), or to the line end when it is not quoted.
 */
const COOKIE_ANSI_RE = /(\$'(?:Set-)?Cookie:\s*)((?:[^'\\\r\n]|\\.)*)/gi
const COOKIE_SQ_RE = /((?<!\$)'(?:Set-)?Cookie:\s*)([^'\r\n]*)/gi
const COOKIE_DQ_RE = /("(?:Set-)?Cookie:\s*)((?:[^"\\\r\n]|\\.)*)/gi
const COOKIE_BARE_RE = new RegExp(String.raw`((?<!['"])\b(?:Set-)?Cookie:\s*)((?:${QUOTED}|'(?=\S)|[^'"\\\r\n]|\\(?!"))+)`, 'gi')
/**
 * A cookie header's value is a credential when any of its `;` segments is a `name=value` pair, read as
 * `parseCookieHeader` reads it (whatever whitespace `trim()` drops around `=`, after an empty or flag segment), or,
 * after `Set-Cookie:`, is one opaque token of 16 or more characters; prose (`The cookie: it was tasty`, `the Set-Cookie:
 * header`) is not.
 */
const cookieHeaderValue = (head: string, value: string): boolean =>
  /(?:^|;)\s*[!#$%&'*+.^_\x60|~0-9A-Za-z-]+\s*=/.test(value) || (/set-/i.test(head) && /^[^\s\\"';&|<>()$\x60*=]{16,}(?![^\s;])/.test(value))
/** A credential value for a bare `cookie` key: a `name=value` payload or an opaque token, never code (`getCookie()`). */
const cookieKeyValue = (value: string): boolean => /^[^=$][^=]*=/.test(value) || looksOpaque(value)
/**
 * `user:password@host` with no scheme (curl reads it as a URL), or after an expansion that may supply one
 * (`${SCHEME}bob:pw@host`). The password runs from the first `:` to the `@`, colons included (`bob:hunter:2@`);
 * `git@host:org/repo` has no password before its `@`.
 */
const BARE_USERINFO_RE = /(?<![^\s'"=(<,})\x60])((?:\/\/)?[A-Za-z0-9._%+-]+:)([^\s@/'"\\]+)(?=@[^\s@/'"\\])/g
/** A `key=value` whose key is percent-encoded (`api%5Fkey=`): the destination decodes the key once, so it is checked decoded. */
const PERCENT_KEY_RE = /(?<![A-Za-z0-9_.%-])((?=[A-Za-z0-9_.%-]*%[0-9A-Fa-f]{2})[A-Za-z0-9_.%-]+=)([^&#\s"'<>]*)/g
const percentDecode = (text: string): string => text.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
/**
 * A listed argv (`['login', '--password', 'hunter2']`, JSON or a Python repr): a quoted flag, then its value (quoted, a
 * bare scalar such as `123456`, or a flat list or dict).
 */
const LISTED_FLAG_RE = /(["'])(-{1,2})([A-Za-z0-9_][A-Za-z0-9_.-]*)\1(\s*,\s*)(?:(["'])((?:\\.|(?!\5)[^\\])*)\5|(\[[^[\]]*\]|\{[^{}]*\}|[^\s,\])}'"[{]+))/g
const EMBEDDED_AWS_RE = /(?:AKIA|ASIA)[A-Z0-9]{16}/g
const ENV_RE = /([A-Z0-9_]{0,50}(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Z0-9_]{0,50})\s*=\s*(['"]?)(\S+)\2/g
/**
 * The Agent's other env names: an all-caps one holding `KEY`, `PASS` or `PW` (`OPENAI_KEY`, `DB_PW`), or a `name_key` /
 * `name_pass` / `name_pw` in any case, URL query parameters included (the Agent skips any text with a URL). One attempt per
 * identifier, which must hold a keyword, so the scan stays linear on long runs (`PWPWPW…`). The value is the shell word
 * after `=`, read by `shellWordEnd` (quotes, escapes, `$'…'`).
 */
const ENV_SUFFIX_RE = /(?<![A-Za-z0-9_])(PGPASSWORD|MYSQL_PWD|SSHPASS|(?=[A-Z0-9_]*(?:KEY|PASS|PW))[A-Z0-9_]+|[A-Za-z0-9_]+_(?:[Kk][Ee][Yy]|[Pp][Aa][Ss][Ss]|[Pp][Ww])(?![A-Za-z0-9_]))[ \t]*=[ \t]*/g
/** The prefilter's view of `ENV_SUFFIX_RE`. */
const ENV_SUFFIX_TEST_RE = new RegExp(ENV_SUFFIX_RE.source)
/**
 * The Agent's env-name keywords, as whole name words (`DB_PW`, `GITHUB_TOKEN`), never inside a word (`KEYBOARD`, `PASSAGE`,
 * `TOKENIZER`, `AUTHOR_KEY`'s `AUTH`).
 */
const ENV_KEYWORD_RE = /(?:^|[^A-Za-z])(?:(?:api|auth|access|refresh|session|secret)[ _.-]?(?:key|token)|token|secret|passwd|password|pass|pw|credential|auth|key)s?(?![A-Za-z])/i
/**
 * Env names whose value is a credential whatever its shape, as whole name words (`DB_PASS`, not `COMPASS_KEY` or
 * `AUTHOR_KEY`); a bare `KEY` needs an opaque value (`SORT_KEY=name` stays).
 */
const ENV_STRONG_NAME_RE = /(?:^|[^A-Za-z])(?:(?:api|auth|access|refresh|session|id|bearer)[ _.-]?(?:key|token)|key[ _.-]?material|secret|passwd|password|pass|pw|credentials?|auth|bearer)s?(?![A-Za-z])/i
/**
 * The Agent's env-assignment gate: a name holding a whole keyword whose value is a credential, because the name is strong
 * or the value opaque (`GITHUB_TOKEN=abc` and `MAX_TOKENS=100` stay). Env lookups (`os.getenv(…)`) name a variable.
 */
const GLUED_CREDENTIAL_NAME_RE = /^(?:PGPASSWORD|MYSQL_PWD|SSHPASS)$/i
const isEnvCredential = (key: string, value: string): boolean =>
  GLUED_CREDENTIAL_NAME_RE.test(key) || (!/^(?:os\.(?:getenv|environ)|process\.env|\$ENV\{)/.test(value) && ENV_KEYWORD_RE.test(key) && (ENV_STRONG_NAME_RE.test(key) || looksOpaque(value)))
/** The Agent's `_looks_like_opaque_credential`: a value shaped like a generated secret rather than a word. */
function looksOpaque(value: string): boolean {
  if (value === '***' || /^[A-Fa-f0-9]{16,}$/.test(value) || /^[A-Za-z0-9_./+=-]{20,}$/.test(value)) return true
  return value.length >= 12 && [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(value)).length >= 2
}
/**
 * `scheme://user:secret@host` (database and basic-auth URLs): the password is masked, the user and host stay. The user
 * and password may be assembled from quoted and escaped shell pieces (`bob:hun'ter2'@`), and every delimiter may be
 * shell-escaped (`https\:\/\/`, `bob\:hunter2`, `hunter2\@`). Any scheme is accepted, a computed one included
 * (`${SCHEME}://`, `$(printf https)://`), since `://` then `user:password@` is userinfo whatever precedes it.
 */
const URL_USERINFO_RE = /(\\?:\\?\/\\?\/(?:[^\s:@/'"\\]|'[^'\n:@/]*'|"[^"\n:@/]*"|\\[^\s:@/])*\\?:)((?:[^\s@/'"\\]|'[^'\n@/]*'|"[^"\n@/]*"|\\[^\s@/])+)(?=\\?@)/g
/** Credential key names in any case and naming style (`access_token`, `clientSecret`, `aws_secret_access_key`, `X-Api-Key`). */
const CRED_QUALIFIED_KEY_NAME = String.raw`(?:private|access|secret|session|signing|encryption|encrypt|master|hmac|symmetric|account|shared[_-]?access)[_-]?key`
const CRED_VALUE_SUFFIX = String.raw`(?:_(?:value|data|b64|base64))?`
const CRED_STRONG_KEY_END_RE = new RegExp(String.raw`(?:password|passwd|${CRED_QUALIFIED_KEY_NAME})${CRED_VALUE_SUFFIX}$`, 'i')
const CRED_KEY_NAME = String.raw`(?:(?:access|refresh|id|auth)[_-]?token|api[_-]?key|access[_-]?key[_-]?id|client[_-]?secret|${CRED_QUALIFIED_KEY_NAME}|client[_-]?key[_-]?data|shared[_-]?access[_-]?signature|mysql_pwd|sshpass|sig|credentials?|authorization|signature|cookie|bearer|secret[_-]?input|key[_-]?material|pass[_-]?phrase|pass(?:in|out)|secret|token|password|passwd)`
/** The prefilter's view of the same key names, so it never skips text the credential rule would mask. */
const CRED_KEY_NAME_RE = new RegExp(CRED_KEY_NAME, 'i')
/** A credential name matched against a whole `_`-joined word run (`secret_access_key`, `session_token`). */
const CRED_KEY_NAME_WORDS_RE = new RegExp(String.raw`^${CRED_KEY_NAME}${CRED_VALUE_SUFFIX}$`, 'i')
/**
 * A shell word with its quote and escape characters removed, as the shell passes it (`--pass'word'` → `--password`),
 * and a JSON `\uXXXX` escape decoded as a JSON parser does (`"pass\u0077ord"` → `password`).
 */
const dequote = (text: string): string => text.replace(/\\\r?\n/g, '').replace(/\\u([0-9A-Fa-f]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\$(?=['"])|['"\\]/g, '')
/**
 * A key names a credential when any of its path segments (`auth.token`, `database.password`, `auth[password]`,
 * `auth["password"]`) ends in a credential name at a word boundary, however deep its namespace, once dequoted
 * (`--pass'word'`)
 * (`COMPANY_PROD_EU_AWS_SECRET_ACCESS_KEY`, `companyProdEuAwsSessionToken`).
 */
export function isCredentialKey(key: string, inventory = false): boolean {
  // MCP historically masks substring names too; keep its editable-mask contract while sharing credential families.
  if (inventory && (/auth|token|key|secret|password|credential/i.test(key) || ENV_STRONG_NAME_RE.test(key))) return true
  if (GLUED_CREDENTIAL_NAME_RE.test(dequote(key))) return true
  return dequote(key).split(/[.:/[\]]/).some((segment) => {
    if (CRED_STRONG_KEY_END_RE.test(segment)) return true
    const words = segment.replace(/^-+/, '').split(/[_-]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/).filter(Boolean).slice(-8)
    for (let i = 0; i < words.length; i += 1) if (CRED_KEY_NAME_WORDS_RE.test(words.slice(i).join('_'))) return true
    return false
  })
}
/**
 * A `key=value`, `key: value` or `--flag value` in text. Any identifier matches; the loop keeps only those
 * `isCredentialKey` accepts (`access_token`, `"clientSecret"`, `X-Api-Key`, `--companyProdEuAwsSecretAccessKey`,
 * `--auth["password"]`, the shell-composed `--pass'word'` / `--pass\word`), fails closed on a key the shell computes
 * (`--pass$(printf word)`, `--pass$W`), and consumes a value only for those, so a non-credential key never swallows the
 * text after it. The whole identifier is
 * read, however long, and matched whole even without a separator: the scan never restarts inside an identifier, so it
 * stays linear.
 */
/**
 * A piece of a key the shell computes: `$(…)` (flat, unquoted), `` `…` `` (no outer spaces), `${…}`, `$NAME`, a
 * positional or special parameter (`$1`, `$@`, `$#`), or an
 * ANSI-C `$'…'` with a backslash escape (`$'\x77ord'`; like any key piece, without spaces, `=` or `:`).
 */
const SUBST_PIECE = String.raw`\$'(?=[^'\s=:]*\\)(?:[^'\\\s=:]|\\\S)*'|\$\([^()\n'"\x60\\]*\)|\x60(?![\s\x60])(?:[^\x60\n\\]|\\.)*(?<![\s\\])\x60|\$\{[^{}\n]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@*#?$!-]`
const CRED_PARAM_RE = new RegExp(String.raw`(?<![A-Za-z0-9_.[\]-])(-{0,2})((?:[A-Za-z0-9_]|${SUBST_PIECE}|(?<=-)\{(?=[^{}\s]*(?:,|\.\.))[^{}\s]*\}|(?<=-)(?=\$[({]|\x60|\{))(?:\[\\?["'][A-Za-z0-9_.-]*\\?["']\]|[A-Za-z0-9_.[\]-]|\$?'[A-Za-z0-9_.-]*'|\$?"[A-Za-z0-9_.-]*"|\\[A-Za-z0-9_.-]|${SUBST_PIECE}|\{(?=[^{}\s]*(?:,|\.\.))[^{}\s]*\})*)((?:\\?["'])?\s*\+?\\?[=:]\s*|\s+|)`, 'g')
/**
 * A substitution, variable or brace-expansion piece of a key (`$(…)`, `` `…` ``, `${…}`, `$NAME`, `{a,b}`, `{1..3}`) right
 * after an identifier character.
 */
/** Where a key's first computed piece starts (`$…`, an escaped ANSI-C `$'…'`, a backtick, a brace expansion). */
const COMPUTED_PIECE_RE = /\$(?:[({A-Za-z_0-9@*#?$!-]|'(?=[^'\s=:]*\\))|\x60|\{(?=[^{}\s]*(?:,|\.\.))/
/** Every computed piece of a key, to tell whether static text follows its first one. */
const COMPUTED_PIECES_RE = new RegExp(String.raw`${SUBST_PIECE}|\{(?=[^{}\s]*(?:,|\.\.))[^{}\s]*\}`, 'g')
const DYNAMIC_KEY_PIECE_RE = /[A-Za-z0-9_](?:\$[({A-Za-z_0-9@*#?$!-]|\$'(?=[^'\s=:]*\\)|`|\{(?=[^{}\s]*(?:,|\.\.)[^{}\s]*\}))/
/** An `Authorization` value's first word when it is a scheme token (`Basic`), and the gap to the credential after it. */
const AUTH_SCHEME_WORD_RE = /^(?!\*+$)[A-Za-z0-9!#$%&*+.^_|~-]+$/
const AUTH_SCHEME_GAP_RE = /[ \t]+(?=\S)/y
const ENV_KEY_NAME_RE = /API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/
/**
 * `curl -u user:secret` / `-uuser:secret` / `--user user:secret`, and the proxy forms `-U` / `--proxy-user` (and the
 * unique abbreviations curl accepts, `--proxy-u` / `--proxy-us` / `--proxy-use`); a quoted
 * pair or quoted secret is masked through its closing quote.
 */
const USER_FLAG_RE = /(?<![A-Za-z0-9-])(?:-[uU][ \t]*|--(?:user|proxy-u(?:s(?:e(?:r)?)?)?)[ \t]+)(?=\S)/g
/** The prefilter's view of `USER_FLAG_RE`. */
const USER_FLAG_TEST_RE = new RegExp(USER_FLAG_RE.source)
const QUERY_KEY_RE = /([?&]key=)([^\s"'&#]+)/gi
/**
 * A Telegram bot token (`bot<id>:<secret>`): the id stays. It starts at an identifier boundary, as the Agent's does: a
 * digit run inside an identifier (`job-a12345678:q-…`) is no bot id, and a long number is scanned once rather than from
 * every digit. An escape spelling before it (`\n`, `\u0020`, `%0A`, an ANSI color code, raw or escaped) is read as the
 * character it encodes, so JSON, repr and URL text keep their separators and an encoded letter (`\x41`) is no boundary.
 */
const TELEGRAM_TOKEN_RE = /(\\[nrtbfv]|\\x[0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|\\U[0-9a-fA-F]{8}|%[0-9a-fA-F]{2}|((?:\x1b|\\x1b|\\u001[bB]|\\033)\[[0-?]*[ -/]*[@-~])|(?<![A-Za-z_\p{Nd}]))(bot)?(\d{8,}):([-A-Za-z0-9_]{30,})/gu
/** Whether an escape spelling before a Telegram id encodes an identifier character, which joins the id to a word. */
function encodesIdentifierChar(boundary: string): boolean {
  if (boundary.length <= 2) return false
  const code = parseInt(boundary.startsWith('%') ? boundary.slice(1) : boundary.slice(2), 16)
  return code > 0x10ffff || /^[A-Za-z_\p{Nd}]$/u.test(String.fromCodePoint(code))
}
/** An E.164 phone number, masked to its first and last digits; never inside a word or encoded data (`ab+1234567`). */
const PHONE_RE = /(?<![A-Za-z0-9])\+[1-9]\d{6,14}(?![A-Za-z0-9])/g
/**
 * A bare token as URL userinfo (`https://TOKEN@github.com`, `ssh://…@`): no `user:` part, at least 5 characters. Round-trip
 * URLs carry tokens in the query, so a bare userinfo credential is never one.
 */
const URL_BARE_TOKEN_RE = /((?:https?|wss?|git|ssh|ftps?|sftp):\/\/)([^\s:@/?#"']{5,})(?=@\S)/gi
/** C0, DEL, C1 and zero-width characters that can split a token body (`ghp_abc\x1bdef`, `sk-abc\u200bdef`). */
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202f\u2060\ufeff]/
const CONTROL_CHARS_RE = new RegExp(CONTROL_CHAR_RE.source, 'g')
/** C0 controls a terminal runs inside an escape sequence without ending it (all but CAN, SUB and ESC), and DEL. */
const SEQ_C0 = String.raw`\x00-\x17\x19\x1c-\x1f\x7f`
/** Where a sequence ends early: CAN or SUB cancels it, and ESC, a C1 control or the end of the text interrupts it. */
const SEQ_CUT = String.raw`(?:[\x18\x1a]|(?=[\x1b\x80-\x9f]|$))`
const SEQ_ESC = String.raw`\x1b[${SEQ_C0}]*`
/** Parameters and intermediates in any order: a parameter after an intermediate makes a terminal ignore the CSI. */
const SEQ_CSI = String.raw`(?:${SEQ_ESC}\[|\x9b)[ -?${SEQ_C0}]*(?:[@-~]|${SEQ_CUT})`
const SEQ_NF = String.raw`${SEQ_ESC}[ -/][ -/${SEQ_C0}]*(?:[0-~]|${SEQ_CUT})`
const SEQ_SINGLE = String.raw`${SEQ_ESC}[0-OQ-WYZ\\\x60-~]`
/**
 * An ECMA-48 escape sequence as a terminal parses it, or one control or zero-width character. The sequences, 7-bit
 * `ESC …` or the C1 code point: CSI (`ESC [` … final byte), the strings OSC (… BEL or ST) and DCS, SOS, PM and APC
 * (… ST), a character-set selection (`ESC ( B`), and a single-character escape (`ESC 7`); each also ends at `SEQ_CUT`.
 * No part of a sequence can start the part after it, which keeps the scan linear.
 */
const ANSI_GAPS_RE = new RegExp(
  [
    SEQ_CSI,
    String.raw`(?:${SEQ_ESC}\]|\x9d)[^\x07\x18\x1a\x1b\x80-\x9f]*(?:\x07|\x1b\\|\x9c|${SEQ_CUT})`,
    String.raw`(?:${SEQ_ESC}[PX^_]|[\x90\x98\x9e\x9f])[^\x18\x1a\x1b\x80-\x9f]*(?:\x1b\\|\x9c|${SEQ_CUT})`,
    SEQ_NF,
    SEQ_SINGLE,
    CONTROL_CHAR_RE.source,
  ].join('|'),
  'g',
)
/** `ANSI_GAPS_RE` with a string's payload kept: only its opener and terminator are gaps. */
const ANSI_PAYLOAD_GAPS_RE = new RegExp([SEQ_CSI, String.raw`${SEQ_ESC}[\]PX^_]`, SEQ_NF, SEQ_SINGLE, CONTROL_CHAR_RE.source].join('|'), 'g')
/**
 * The views a split token is matched on: without whole escape sequences, without them but keeping string payloads (a
 * terminal title can hold a token), and without control characters only (an escape's final byte can be a token's).
 */
const SPLIT_VIEWS = [ANSI_GAPS_RE, ANSI_PAYLOAD_GAPS_RE, CONTROL_CHARS_RE]
/** `ANSI_GAPS_RE` without the whitespace controls, so a view keeps its lines and words apart. */
const DISPLAY_GAPS_RE = new RegExp(String.raw`(?![\t-\r])(?:${ANSI_GAPS_RE.source})`, 'g')
const ANSI_GAP_AT_RE = new RegExp(ANSI_GAPS_RE.source, 'y')
const TOKEN_CHAR_RE = /[A-Za-z0-9_-]/
/** A character a credential's prefix or body can hold (`SG.`, `glrt-a.b`, `gAAAA…=`): what a fail-closed run walks. */
const RUN_CHAR_RE = /[A-Za-z0-9_./+=-]/
const payloadCharacter = (char: string, learned: boolean): boolean => learned ? !CONTROL_CHAR_RE.test(char) : RUN_CHAR_RE.test(char)
/** A string sequence's opener, with an OSC's command number (`8;`), which is no payload. */
const STRING_OPENER_RE = new RegExp(String.raw`^(?:(?:${SEQ_ESC}\]|\x9d)(?:\d*;)?|${SEQ_ESC}[PX^_]|[\x90\x98\x9e\x9f])`)
const STRING_ANYWHERE_RE = new RegExp(STRING_OPENER_RE.source.slice(1))
const PAYLOAD_RUN_CAP = 65_536
/**
 * The token families a split token is joined for, each with its own boundaries: `CRED_RE`'s prefixes, and `JWT_RE`, whose
 * `\b` lets a JWT start after a `-` and which has no right boundary.
 */
const TOKEN_TEST_RE = new RegExp(`${CRED_RE.source}|${JWT_RE.source}`)
/** `CRED_RE`'s prefix and body from a position, without its boundaries (a split token checks the original ones). */
const CRED_RUN_RE = new RegExp(CRED_RE.source.replace(/^\(\?<!\[A-Za-z0-9\]\)/, '').replace(/\(\?!\[A-Za-z0-9_-\]\)$/, ''), 'y')
const JWT_RUN_SOURCE = JWT_RE.source.replace(/^\\b/, '')
/** A credential's or JWT's prefix and body from a position, without its boundaries. */
const TOKEN_RUN_RE = new RegExp(`${CRED_RUN_RE.source}|${JWT_RUN_SOURCE}`, 'y')
const SPLIT_TOKEN_CAP = 1024
/** Where a `CRED_RE` prefix and body start at a boundary, however they end. */
const CRED_START_RE = new RegExp(CRED_RE.source.replace(/\(\?!\[A-Za-z0-9_-\]\)$/, ''), 'g')
const TOKEN_START_RE = new RegExp(`${CRED_START_RE.source}|${JWT_RE.source}`, 'g')
const TOKEN_WHOLE_RE = new RegExp(`^(?:${CRED_RE.source}|${JWT_RE.source})$`)
/** `TOKEN_START_RE` and `TOKEN_RUN_RE` without their body: a token's prefix, however little of its body follows. */
const TOKEN_PREFIX_RE = new RegExp(`${CRED_START_RE.source.replace(/\{\d+,?\}/g, '{0}')}|\\beyJ`, 'g')
const TOKEN_PREFIX_RUN_RE = new RegExp(`${CRED_RUN_RE.source.replace(/\{\d+,?\}/g, '{0}')}|eyJ`, 'y')
/** A URL query parameter's value, up to the next `&` or `#`. */
const QUERY_VALUE_RE = /[^&#]*/y
const B64_PEM_RE = /LS0tLS1CRUdJTi[A-Za-z0-9+/=]{60,}/g
const AGE_KEY_RE = /AGE-SECRET-KEY-1[0-9A-Z]{20,}/g
const PPK_EOL = String.raw`(?:\r?\n|\\r\\n|\\n)`
const PPK_PRIVATE_RE = new RegExp(String.raw`(?<![\w-])(Private-Lines:[ \t]*[0-9]+[ \t]*(${PPK_EOL}))(?:[ \t]*(?:[0-9]+[|:\t][ \t]*)?[A-Za-z0-9+/=]{16,}[ \t]*(?:${PPK_EOL}|$))+`, 'g')
const BASIC_PAIR_NAME_RE = /auth|basic|cred|login|proxy|userpass|userinfo/i
const CONNSTR_KEY_RE = /(?<![^\s;"'])(?:password|pwd)[ \t]*=[ \t]*/gi
const CONNSTR_KEY_TEST_RE = new RegExp(CONNSTR_KEY_RE.source, 'i')
const CONNSTR_COMPANION_RE = /(?<![^\s;"'])(?:host|server|data\s+source|address|addr|network\s+address|user\s*id|uid|user(?:name)?|database|dbname|hostaddr|initial\s+catalog|port)[ \t]*=/i
const CONNSTR_SEMICOLON_RE = /;[ \t]*(?:host|server|database|dbname|user(?:name)?|uid|pwd|password|driver|encrypt|port|sslmode|data\s+source)[ \t]*=/i
const SAS_RE = /(?<![^;,?&'"\s])(SharedAccessSignature=)([^;\s'"),`|]+)/gi
const PEM_OPENER = '-----BEGIN'
/**
 * A private key through its end marker (captured) or, when that is missing (a display cap cut it off), to the end of the
 * text.
 */
const PRIVKEY_RE = /-----BEGIN[A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?(-----END[A-Z ]*PRIVATE KEY(?: BLOCK)?-----)|[\s\S]*$)/g
/** `PRIVKEY_RE` after its opener, from a position. */
const PRIVKEY_REST_RE = new RegExp(PRIVKEY_RE.source.slice(PEM_OPENER.length), 'y')
const CODE_ENV_KEY_LITERAL_RE = /([A-Z0-9_]{0,50}(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Z0-9_]{0,50}=)(["'][)\]:,]+|[)\]:,]+)/y
const ENV_KEY_PREFIX_RE = /([A-Z0-9_]{0,50}(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Z0-9_]{0,50}=)/g
const REDACTED_ENV_VALUE_RE = /(?:\*{3,}|[A-Za-z0-9][A-Za-z0-9_.:/+-]{0,32}\.\.\.[A-Za-z0-9_.:/+-]{1,16})/y

/**
 * Where a credential or JWT split by control or zero-width characters (`ghp_abc\x1bdef`, `ghp_abc\ndef…`) starting at `i` of the
 * stripped text ends there, or -1. The run of its prefix and body is read once (capped), then the longest candidate is
 * taken that ends at a piece boundary of the original, is a whole token, is not the name of a `KEY=` that follows,
 * and never reaches a line holding a whole token itself (that line is the prefix pass's and joins nothing).
 */
function splitTokenEnd(text: string, stripped: string, kept: number[], i: number): number {
  TOKEN_RUN_RE.lastIndex = 0
  // ponytail: a split credential longer than SPLIT_TOKEN_CAP is cut at the cap; raise it if longer tokens appear.
  const run = TOKEN_RUN_RE.exec(stripped.slice(i, i + SPLIT_TOKEN_CAP))?.[0]
  if (!run) return -1
  const start = kept[i]!
  let limit = kept[i + run.length - 1]! + 1
  for (let lineStart = start; lineStart < limit; ) {
    const lineEnd = text.slice(lineStart, limit).search(/[\r\n]/)
    const end = lineEnd === -1 ? limit : lineStart + lineEnd
    if (TOKEN_TEST_RE.test(text.slice(lineStart, end))) {
      limit = lineStart === start ? end : lineStart
      break
    }
    if (lineEnd === -1) break
    lineStart = end + 1
  }
  for (let e = i + run.length; e > i; e -= 1) {
    const atBoundary = e === stripped.length || kept[e]! - kept[e - 1]! > 1 || (e === i + run.length && !/[A-Za-z0-9_-]/.test(stripped[e]!))
    const originalEnd = kept[e - 1]! + 1
    if (!atBoundary || originalEnd > limit || !TOKEN_WHOLE_RE.test(stripped.slice(i, e)) || /^[ \t]*=/.test(text.slice(originalEnd, originalEnd + 64))) continue
    return e
  }
  return -1
}

/** The text without the gaps of `gaps`, and the original index of each kept character, or null when it has none. */
function splitView(text: string, gaps: RegExp): { stripped: string; kept: number[] } | null {
  const stripped = text.replace(gaps, '')
  if (stripped.length === text.length) return null
  const kept: number[] = []
  let at = 0
  for (const m of text.matchAll(gaps)) {
    while (at < m.index) kept.push(at++)
    at += m[0].length
  }
  while (at < text.length) kept.push(at++)
  return { stripped, kept }
}

/**
 * The original spans, and the joined text, of prefixed credentials and JWTs whose body a gap of one of `SPLIT_VIEWS` splits,
 * matched on the text without those gaps, plus `payloadRunSpan`'s from each prefix. A token starts at a boundary of the
 * stripped text, or where a stripped gap hid the original one (`note\nghp_…`); one starting inside a token already
 * masked is part of it.
 */
function splitTokenSpans(text: string, gaps: RegExp): [number, number, string][] {
  const view = splitView(text, gaps)
  if (!view) return []
  const { stripped, kept } = view
  const starts = [...stripped.matchAll(TOKEN_START_RE)].map((m) => m.index)
  const prefixStarts = [...stripped.matchAll(TOKEN_PREFIX_RE)].map((m) => m.index)
  for (let i = 1; i < kept.length; i += 1) {
    if (kept[i]! - kept[i - 1]! <= 1 || !TOKEN_CHAR_RE.test(stripped[i - 1]!)) continue
    starts.push(i)
    TOKEN_PREFIX_RUN_RE.lastIndex = i
    if (TOKEN_PREFIX_RUN_RE.test(stripped)) prefixStarts.push(i)
  }
  const spans: [number, number, string][] = []
  let scanned = 0
  for (const i of starts.sort((a, b) => a - b)) {
    if (i < scanned) continue
    const e = splitTokenEnd(text, stripped, kept, i)
    if (e === -1) continue
    spans.push([kept[i]!, kept[e - 1]! + 1, stripped.slice(i, e)])
    scanned = e
  }
  return [...spans, ...payloadRunSpans(text, prefixStarts.map((i) => kept[i]!))]
}

/** `payloadRunSpan`'s spans from credential prefixes at these original indices, each run walked once. */
function payloadRunSpans(text: string, starts: number[]): [number, number, string][] {
  const spans: [number, number, string][] = []
  let walked = 0
  for (const start of starts.sort((a, b) => a - b)) {
    if (start < walked) continue
    const [span, reached] = payloadRunSpan(text, start)
    if (span) spans.push(span)
    walked = reached
  }
  return spans
}

/** A string sequence's terminator: BEL (OSC only), ST, or CAN or SUB cancelling it. */
const STRING_END_RE = /(?:\x07|\x1b\\|\x9c|[\x18\x1a])$/

/** Tags a candidate that can grow only into a JWT prefix: one starting after a `-`, a boundary for `JWT_RE`'s `\b` alone. */
const JWT_ONLY = '\0'
/**
 * What a piece after `prev` (undefined after a gap) seeds: any prefix after a non-token character, only a JWT's after a
 * `-`, none after a word character.
 */
const seedAfter = (prev: string | undefined): string | null => (prev === undefined || !TOKEN_CHAR_RE.test(prev) ? '' : prev === '-' ? JWT_ONLY : null)

/**
 * Where a credential or JWT prefix or a private key's opener starts, where it ends, and which marker it is, when its
 * pieces lie apart in a run of token characters and escape sequences, with a string payload between them taken whole or
 * skipped (`g\x1b]0;x\x07h\x1b]0;p_\x07…`), so that no view holds it whole.
 * Display characters are mandatory and each payload's optional. A piece starts on the display after a gap or a non-token
 * character (`.`), or in a payload's trailing run after its start or a non-token character, where `payloadRunSpan` can
 * walk from it; a JWT's also after a `-`.
 * Candidates live only while they can grow into a prefix, which bounds them and keeps the scan linear.
 */
function crossPayloadPrefixStarts(text: string, learned?: { markers: ReadonlySet<string>; stems: ReadonlySet<string> }): [start: number, end: number, marker: string][] {
  const starts: [number, number, string][] = []
  if (!/[\x1b\x90\x98\x9d-\x9f]/.test(text)) return starts
  const markers = learned?.markers ?? PAYLOAD_MARKERS
  const stems = learned?.stems ?? PAYLOAD_MARKER_STEMS
  const seed: typeof seedAfter = learned ? () => '' : seedAfter
  // Each candidate string, with the original index of its earliest start.
  let candidates = new Map<string, number>()
  // Grows a candidate by the run characters of `chars`, which starts at original index `at`.
  const grow = (into: Map<string, number>, candidate: string, start: number, chars: string, at: number): void => {
    if (learned && starts.length) return
    for (let j = 0; j < chars.length; j += 1) {
      if (!payloadCharacter(chars[j]!, Boolean(learned))) continue
      candidate += chars[j]!
      if (markers.has(candidate)) {
        // A shorter learned marker must not expose an earlier prefix still being assembled.
        if (learned) for (const pending of [...candidates.values(), ...into.values()]) start = Math.min(start, pending)
        return void starts.push([start, at + j + 1, candidate])
      }
      if (!stems.has(candidate)) return
    }
    const seen = into.get(candidate)
    if (seen === undefined || start < seen) into.set(candidate, start)
  }
  // The last display character, unless a gap came after it: what a piece starting here may seed.
  let prev: string | undefined
  for (let k = 0; k < text.length; ) {
    ANSI_GAP_AT_RE.lastIndex = k
    const gap = ANSI_GAP_AT_RE.exec(text)?.[0]
    if (gap) {
      const from = STRING_OPENER_RE.exec(gap)?.[0].length ?? gap.length
      const end = Math.max(from, gap.length - (STRING_END_RE.exec(gap)?.[0].length ?? 0))
      const next = new Map(candidates)
      for (const [candidate, start] of candidates) grow(next, candidate, start, gap.slice(from, end), k + from)
      let tail = end
      while (tail > from && payloadCharacter(gap[tail - 1]!, Boolean(learned))) tail -= 1
      for (let j = tail; j < end && (!learned || !starts.length); j += 1) {
        const initial = seed(j === tail ? undefined : gap[j - 1])
        if (initial !== null) grow(next, initial, k + j, gap.slice(j, end), k + j)
      }
      candidates = next
      prev = undefined
      k += gap.length
    } else if (payloadCharacter(text[k]!, Boolean(learned))) {
      const next = new Map<string, number>()
      for (const [candidate, start] of candidates) grow(next, candidate, start, text[k]!, k)
      const initial = seed(prev)
      if (initial !== null) grow(next, initial, k, text[k]!, k)
      candidates = next
      prev = text[k]!
      k += 1
    } else {
      candidates.clear()
      prev = undefined
      k += 1
    }
    if (learned && starts.length) return starts
  }
  return starts
}

/**
 * Fail-closed for a token split across string payloads: from a credential prefix at `start`, the span through the run of
 * token characters and whole escape sequences after it, when a string payload in the run holds token characters, and
 * where the run stopped. Any subset of payloads can hold a token's pieces and the rest junk
 * (`\x1b]0;ghp_ab\x1b]0;x_y\x07cd…`), so the run is masked whole rather than rebuilt.
 */
function payloadRunSpan(text: string, start: number): [[number, number, string] | null, number] {
  let token = ''
  let end = start
  let hidden = false
  let k = start
  // ponytail: a run longer than PAYLOAD_RUN_CAP is masked in pieces; raise it if longer hidden tokens appear.
  while (k < text.length && k - start < PAYLOAD_RUN_CAP) {
    ANSI_GAP_AT_RE.lastIndex = k
    const gap = ANSI_GAP_AT_RE.exec(text)?.[0]
    if (gap) {
      const from = STRING_OPENER_RE.exec(gap)?.[0].length ?? gap.length
      for (let j = from; j < gap.length; j += 1) {
        if (!RUN_CHAR_RE.test(gap[j]!)) continue
        token += gap[j]!
        end = k + j + 1
        hidden = true
      }
      k += gap.length
    } else if (RUN_CHAR_RE.test(text[k]!)) {
      token += text[k]!
      end = k += 1
    } else break
  }
  return [hidden ? [start, end, token] : null, k]
}

/**
 * The original spans of private keys a gap of one of `SPLIT_VIEWS` splits (`-----BE\x1b[1mGIN …`), matched on each view,
 * and of those whose opener lies apart across string payloads (`-----B\x1b]0;x\x07E\x1b]0;GIN\x07 …`), matched on each
 * view from where the opener ends. A whole key is `PRIVKEY_RE`'s on the text itself. A key one view leaves open runs to
 * the end of the text only when no view closes one there (`-----END PRI\x1b[1mVATE KEY-----`).
 */
function privateKeySpans(text: string): [number, number, string][] {
  // Split views only remove bytes; a PEM opener still requires a literal hyphen.
  if (!text.includes('-')) return []
  const openers = crossPayloadPrefixStarts(text).filter(([, , marker]) => marker === PEM_OPENER).sort((a, b) => a[1] - b[1])
  const closed: [number, number, string][] = []
  const open: [number, number, string][] = []
  for (const gaps of SPLIT_VIEWS) {
    const view = splitView(text, gaps)
    if (!view) continue
    const { stripped, kept } = view
    // A key running to the end of the view runs to the end of the text, past any trailing gap.
    const end = (e: number): number => (e === stripped.length ? text.length : kept[e - 1]! + 1)
    for (const m of stripped.matchAll(PRIVKEY_RE)) (m[1] ? closed : open).push([kept[m.index]!, end(m.index + m[0].length), ''])
    let i = 0
    let scanned = 0
    for (const [start, opened] of openers) {
      if (opened < scanned) continue
      while (i < kept.length && kept[i]! < opened) i += 1
      PRIVKEY_REST_RE.lastIndex = i
      const m = PRIVKEY_REST_RE.exec(stripped)
      if (!m) continue
      scanned = end(PRIVKEY_REST_RE.lastIndex)
      const spans = m[1] ? closed : open
      spans.push([start, scanned, ''])
    }
  }
  return [...closed, ...open.filter(([start]) => !closed.some(([from, to]) => from <= start && start < to))]
}

/** Masks each union of the split-token spans every view finds, so no view masks a piece of a token another one joins. */
function maskSplitTokens(text: string): string {
  const starts = crossPayloadPrefixStarts(text).flatMap(([start, , marker]) => (marker === PEM_OPENER ? [] : [start]))
  return maskSpans(text, [...SPLIT_VIEWS.flatMap((gaps) => splitTokenSpans(text, gaps)), ...payloadRunSpans(text, starts)], mask)
}

/** Replaces each union of overlapping original spans, given the longest of their texts. */
function maskSpans(text: string, found: [number, number, string, boolean?][], replace: (token: string, opaque: boolean, overlaps: number) => string): string {
  const spans = found.sort((a, b) => a[0] - b[0])
  let out = ''
  let last = 0
  for (let k = 0; k < spans.length; ) {
    const start = spans[k]![0]
    let [, end, token, opaque = false] = spans[k]!
    let overlaps = 1
    for (k += 1; k < spans.length && spans[k]![0] < end; k += 1) {
      const [, nextEnd, nextToken, nextOpaque = false] = spans[k]!
      opaque ||= nextOpaque
      overlaps += 1
      end = Math.max(end, nextEnd)
      if (nextToken.length > token.length) token = nextToken
    }
    out += text.slice(last, start) + replace(token, opaque, overlaps)
    last = end
  }
  return out + text.slice(last)
}

function mask(token: string): string {
  // By code point, so a partial mask never splits a surrogate pair into invalid JSON.
  const chars = Array.from(token)
  return chars.length >= 18 ? `${chars.slice(0, 6).join('')}...${chars.slice(-4).join('')}` : '***'
}

/** Restore `KEY=)` style code literals the env regex would otherwise mangle. */
function restoreCodeEnvKeyLiterals(original: string, redacted: string): string {
  const literalOccurrences = new Map<string, string>()
  const originalCounts = new Map<string, number>()
  if (assignmentScan.hasSubscribers) assignmentScan.publish({ purpose: 'restore', characters: original.length })
  for (const m of original.matchAll(ENV_KEY_PREFIX_RE)) {
    const prefix = m[1] ?? ''
    const occurrence = originalCounts.get(prefix) ?? 0
    originalCounts.set(prefix, occurrence + 1)
    CODE_ENV_KEY_LITERAL_RE.lastIndex = m.index
    const literal = CODE_ENV_KEY_LITERAL_RE.exec(original)
    if (literal) literalOccurrences.set(`${prefix}\u0000${occurrence}`, literal[2] ?? '')
  }
  if (!literalOccurrences.size) return redacted
  const redactedCounts = new Map<string, number>()
  const pieces: string[] = []
  let last = 0
  if (assignmentScan.hasSubscribers) assignmentScan.publish({ purpose: 'restore', characters: redacted.length })
  for (const m of redacted.matchAll(ENV_KEY_PREFIX_RE)) {
    const prefix = m[1] ?? ''
    const occurrence = redactedCounts.get(prefix) ?? 0
    redactedCounts.set(prefix, occurrence + 1)
    const suffix = literalOccurrences.get(`${prefix}\u0000${occurrence}`)
    if (suffix === undefined) continue
    REDACTED_ENV_VALUE_RE.lastIndex = m.index + m[0].length
    const value = REDACTED_ENV_VALUE_RE.exec(redacted)
    if (!value) continue
    pieces.push(redacted.slice(last, value.index), suffix)
    last = value.index + value[0].length
  }
  if (!pieces.length) return redacted
  pieces.push(redacted.slice(last))
  return pieces.join('')
}

/**
 * The index of the quote closing an enclosing `quote` (`'`, `"` or ANSI-C `$'`) at or after `from` (`-1` if none),
 * skipping escaped quotes inside `"…"` and `$'…'`, memoized per quoted region so many values inside one long quoted
 * argument share one scan.
 */
function enclosingClose(text: string): (from: number, quote: string) => number {
  let cachedQuote = ''
  let cachedFrom = -1
  let cachedClose = -1
  return (from: number, quote: string): number => {
    if (quote === cachedQuote && from >= cachedFrom && (cachedClose === -1 || from <= cachedClose)) return cachedClose
    const close = quote.slice(-1)
    let k = from
    while (k < text.length && text[k] !== close) k += quote !== "'" && text[k] === '\\' ? 2 : 1
    cachedQuote = quote
    cachedFrom = from
    cachedClose = k < text.length ? k : -1
    return cachedClose
  }
}

/**
 * The index of the `\"` closing a JSON string escaped inside a double-quoted shell string, scanning from `from` (just after
 * the opening `\"`): shell escapes decode first (`\\` is a JSON backslash, `\"` a JSON quote), then a JSON backslash escapes
 * the next JSON character, so `\\\"` inside the value is an escaped quote, not the close. `-1` if none.
 */
function escapedJsonClose(text: string, from: number): number {
  let jsonEscape = false
  for (let k = from; k < text.length; ) {
    let json: string
    let width: number
    if (text[k] === '\\' && (text[k + 1] === '\\' || text[k + 1] === '"')) { json = text[k + 1]!; width = 2 } else { json = text[k]!; width = 1 }
    if (jsonEscape) jsonEscape = false
    else if (json === '\\') jsonEscape = true
    else if (json === '"') return width === 2 ? k : -1
    k += width
  }
  return -1
}

/**
 * The end (exclusive) of the shell word starting at `start`: adjacent quoted (`'…'`, `"…"` with escapes, `$'…'`), escaped
 * (`\ `) and bare pieces, a leading `[…]`/`{…}`/`(…)` container (balanced; the sidecar's Python repr of nested args), or JSON escaped inside a shell string (`\"…\"`).
 * It stops at shell metacharacters outside a container, at `, ] }` that follow the word, and at the quote that encloses the argument
 * (`-H "X-Api-Key: value"`). An unterminated quote at the word's start runs to the line end; one mid-word closes the word
 * when a word boundary or the end follows it, and is a literal character of the word otherwise (`pre'tail` is one word).
 * One pass, so redaction stays linear.
 */
function shellWordEnd(text: string, start: number, enclosing: string, closeOf: (from: number, quote: string) => number = enclosingClose(text)): number {
  const lineEnd = (from: number): number => { const n = text.indexOf('\n', from); return n === -1 ? text.length : n }
  const endsWord = (at: number): boolean => at >= text.length || SHELL_WORD_BOUNDARY_RE.test(text[at]!)
  // Inside an enclosing quote a bare value is literal up to that quote's close, spaces and newlines included; a quoted,
  // container or escaped-JSON value keeps its own piece structure.
  if (enclosing && !/^(?:\$?["'`]|[[{(]|\\")/.test(text.slice(start, start + 2))) {
    const close = closeOf(start, enclosing)
    if (close === -1) return lineEnd(start)
    // The word goes on past the enclosing quote when an adjacent piece follows (`'--password=foo'bar`).
    // An empty continuation (`"…", "x"`: JSON structure) leaves the word, and the enclosing quote, at the close.
    const next = text[close + 1] ?? ''
    const after = next && !SHELL_WORD_BOUNDARY_RE.test(next) ? shellWordEnd(text, close + 1, '', closeOf) : close
    return after === close + 1 ? close : after
  }
  let depth = 0
  let i = start
  while (i < text.length) {
    const c = text[i]!
    if (i !== start && c === enclosing.slice(-1)) return i
    // `\"…\"` is a piece (JSON escaped inside a shell string) at the value's start or in a container; mid-word, `\"` is
    // an escaped quote like any other escape.
    if (c === '\\' && text[i + 1] === '"' && i !== start && depth === 0) i += 2
    else if (c === '\\' && text[i + 1] === '"') {
      const close = escapedJsonClose(text, i + 2)
      if (close === -1) return lineEnd(i)
      i = close + 2
    } else if (c === '\\') i += 2
    // ANSI-C `$'…'`: a backslash escapes the next character, `\'` included.
    else if (c === '$' && text[i + 1] === "'") {
      let k = i + 2
      while (k < text.length && text[k] !== "'") k += text[k] === '\\' ? 2 : 1
      if (k < text.length) i = k + 1
      else if (i === start) return lineEnd(i)
      else if (endsWord(i + 2)) return i
      else i += 2
    } else if (c === '$' && text[i + 1] === '"') i += 1
    // A command substitution (`$(…)`, backticks) cannot be bounded without a shell parser (`case` patterns carry unmatched
    // `)`, backticks nest by escaping, and either may span lines): mask to the end of the text. `${…}` is balanced, quote-
    // and escape-aware.
    else if (c === '$' && text[i + 1] === '(') return text.length
    // Process substitution (`<(…)`, `>(…)`) likewise.
    else if ((c === '<' || c === '>') && text[i + 1] === '(') return text.length
    else if (c === '$' && text[i + 1] === '{') {
      let k = i + 2
      let d = 1
      while (k < text.length && d > 0) {
        const ch = text[k]!
        if (ch === '\\') k += 2
        else if (ch === "'") { const q = text.indexOf("'", k + 1); k = q === -1 ? text.length : q + 1 }
        else if (ch === '"') { k += 1; while (k < text.length && text[k] !== '"') k += text[k] === '\\' ? 2 : 1; k += 1 }
        // A command substitution inside the expansion can hold a literal `}`: mask to the line end.
        else if ((ch === '$' && text[k + 1] === '(') || ch === '`') return text.length
        else { if (ch === '{') d += 1; else if (ch === '}') d -= 1; k += 1 }
      }
      if (d > 0) return lineEnd(i)
      i = k
    } else if (c === '`') return text.length
    else if (c === "'") {
      const close = text.indexOf("'", i + 1)
      if (close !== -1) i = close + 1
      else if (i === start) return lineEnd(i)
      else if (endsWord(i + 1)) return i
      else i += 1
    } else if (c === '"') {
      let k = i + 1
      while (k < text.length && text[k] !== '"') k += text[k] === '\\' ? 2 : 1
      if (k < text.length) i = k + 1
      else if (i === start) return lineEnd(i)
      else if (endsWord(i + 1)) return i
      else i += 1
    } else if ((c === '[' || c === '{' || (c === '(' && i === start)) && (i === start || depth > 0)) { depth += 1; i += 1 }
    else if (c === '(' && depth > 0) { depth += 1; i += 1 }
    else if ((c === ']' || c === '}' || c === ')') && depth > 0) {
      depth -= 1; i += 1
      // A leading container is the whole value.
      if (depth === 0) return i
    } else if (c === '\n') return i
    // Shell metacharacters end a word outside a container.
    else if (depth === 0 && SHELL_WORD_BOUNDARY_RE.test(c)) return i
    // `,` `]` `}` inside a bare word are part of it (`correct]horse`); before a space, quote or the end they are structure.
    else if (depth === 0 && /[,\]}]/.test(c) && !/^[^\s,\]})"'\\]/.test(text[i + 1] ?? '')) return i
    else i += 1
  }
  return Math.min(i, text.length)
}

const isProseApostrophe = (text: string, at: number): boolean =>
  text[at] === "'" && /\p{L}/u.test(text[at - 1] ?? '') && /\p{L}/u.test(text[at + 1] ?? '')

/**
 * The shell quote open at each position, read left to right once: `advance(index)` returns the quote (`'` or `"`) that
 * encloses `index`, or `''`. Quotes span lines (a multi-line argument); an apostrophe inside a word is prose.
 */
function quoteTracker(text: string): (index: number) => string {
  let pos = 0
  let state = ''
  let escaped = -1
  return (index: number): string => {
    for (; pos < index; pos += 1) {
      const c = text[pos]
      if (c === '\\' && state !== "'") escaped = pos += 1
      // An apostrophe between two letters is prose (`don't`), not a quote.
      else if (isProseApostrophe(text, pos)) continue
      // `$'…'` is ANSI-C quoted: a backslash inside escapes the next character, `\'` included.
      else if (state === '' && c === "'" && text[pos - 1] === '$' && escaped !== pos - 1) state = "$'"
      else if (state === '' && (c === "'" || c === '"')) state = c
      else if (c === state.slice(-1)) state = ''
    }
    return state
  }
}

/** A masked shell word: a single quoted piece keeps its quotes (`'***'`), anything else is `***`. */
function maskShellWord(value: string): string {
  const quoted = splitQuoted(value)
  return quoted && !/^\$?(["']).*\1.+/s.test(value) ? `${quoted.open}***${quoted.close}` : '***'
}

/** A shell word's content, for the "nothing to mask" checks: the inside of a single quoted piece, else the word. */
const shellWordInner = (value: string): string => splitQuoted(value)?.inner ?? value

/**
 * `ENV_SUFFIX_RE` assignments whose name is a credential (`DB_PASS=`, `openai_key=`). A password-class name masks any value,
 * punctuation-only included; a bare `KEY` masks an opaque one. A plain value keeps the Agent's partial mask; a quoted,
 * escaped or composed one is masked whole. Env lookups (`os.getenv(…)`) and masked values stay.
 */
function redactEnvSuffixes(text: string): string {
  let out = ''
  let last = 0
  const quoteAt = quoteTracker(text)
  const closeOf = enclosingClose(text)
  // A skipped value does not move the scan past its word: a later match inside that word reuses its end, and a value is
  // judged by its head, so many assignments inside one long word (`a_key=x\ a_key=x\ …`) still scan it once.
  let wordEnd = -1
  ENV_SUFFIX_RE.lastIndex = 0
  for (let m = ENV_SUFFIX_RE.exec(text); m; m = ENV_SUFFIX_RE.exec(text)) {
    const key = m[1]!
    const valueStart = m.index + m[0].length
    wordEnd = valueStart < wordEnd ? wordEnd : shellWordEnd(text, valueStart, quoteAt(valueStart), closeOf)
    // A URL query parameter's value ends at the next `&` or `#`, as in `redactCredentialParams`.
    QUERY_VALUE_RE.lastIndex = valueStart
    const valueEnd = /[?&]/.test(text[m.index - 1] ?? '') ? Math.min(wordEnd, valueStart + QUERY_VALUE_RE.exec(text)![0].length) : wordEnd
    const value = text.slice(valueStart, valueEnd)
    const head = value.slice(0, 128)
    const inner = shellWordInner(head)
    if (!inner.trim() || inner === '***' || !isEnvCredential(key, shellDequote(head))) continue
    out += text.slice(last, valueStart) + (/^[^\s'"\\$`]+$/.test(value) ? mask(value) : maskShellWord(value))
    last = valueEnd
    ENV_SUFFIX_RE.lastIndex = Math.max(valueEnd, ENV_SUFFIX_RE.lastIndex)
  }
  return out + text.slice(last)
}

/** Connection grammars are selected per line; shell value boundaries always use the complete text. */
function redactConnectionStrings(text: string): string {
  if (!CONNSTR_KEY_TEST_RE.test(text)) return text
  const closeOf = enclosingClose(text)
  const quoteAt = quoteTracker(text)
  let out = ''
  let last = 0
  let lineEnd = -1
  let companion = false
  let semicolon = false
  CONNSTR_KEY_RE.lastIndex = 0
  for (let m = CONNSTR_KEY_RE.exec(text); m; m = CONNSTR_KEY_RE.exec(text)) {
    if (m.index >= lineEnd) {
      const lineStart = text.lastIndexOf('\n', m.index) + 1
      const nextLine = text.indexOf('\n', m.index)
      lineEnd = nextLine === -1 ? text.length : nextLine
      const line = text.slice(lineStart, lineEnd)
      companion = CONNSTR_COMPANION_RE.test(line)
      semicolon = CONNSTR_SEMICOLON_RE.test(line)
    }
    if (!companion) { CONNSTR_KEY_RE.lastIndex = lineEnd; continue }
    const start = CONNSTR_KEY_RE.lastIndex
    let end = start
    const open = text[start]
    const close = semicolon && open === '{' ? '}' : open === '"' || open === "'" ? open : ''
    if (close) {
      end += 1
      while (end < lineEnd) {
        if (!semicolon && text[end] === '\\') { end += 2; continue }
        if (text[end] === close) {
          if (semicolon && text[end + 1] === close) { end += 2; continue }
          end += 1
          break
        }
        end += 1
      }
    } else {
      while (end < lineEnd && !(semicolon ? /[;"'\r]/ : /[\s"']/).test(text[end]!)) end += !semicolon && text[end] === '\\' ? 2 : 1
    }
    end = Math.min(end, lineEnd)
    if (start === end) continue
    // An expansion or quoted shell word can cross lines. Keep its whole boundary before replacing its opener.
    const shellEnd = shellWordEnd(text, start, quoteAt(start), closeOf)
    const closed = close && text[end - 1] === close
    const replacement = shellEnd > end ? maskShellWord(text.slice(start, shellEnd)) : close ? `${open}***${closed ? close : ''}` : '***'
    end = Math.max(end, shellEnd)
    out += text.slice(last, start) + replacement
    last = end
    CONNSTR_KEY_RE.lastIndex = end
  }
  return out + text.slice(last)
}

/**
 * A key whose only credential name is a bare `cookie` (`cookie`, `self.cookie`, `--cookie`, a `Set-Cookie` header): its
 * value shape decides. A qualified name (`SESSION_COOKIE`, `X_COOKIE`) masks any value.
 */
function weakCookieKey(key: string): boolean {
  const segments = dequote(key).replace(/^-+/, '').split(/[.:/[\]]/).filter(Boolean)
  return /^(?:set-)?cookie$/i.test(segments.at(-1) ?? '') && !segments.slice(0, -1).some((segment) => isCredentialKey(segment))
}

/** Credential parameters (`CRED_PARAM_RE`) with their whole shell-word value fully masked. */
function redactCredentialParams(text: string, unquotedKeysOnly = false): string {
  let out = ''
  let last = 0
  const quoteAt = quoteTracker(text)
  const closeOf = enclosingClose(text)
  let queryWordEnd = -1
  CRED_PARAM_RE.lastIndex = 0
  for (let m = CRED_PARAM_RE.exec(text); m; m = CRED_PARAM_RE.exec(text)) {
    const [head, dash = '', key = '', sep = ''] = m
    if (unquotedKeysOnly && quoteAt(m.index)) continue
    const keyEnd = m.index + head.length
    // A masked word may swallow a later flag's name but leave its value outside the mask. Keep scanning heads,
    // skipping those wholly masked before parsing their values, so overlapping heads still cost one scan.
    if (keyEnd <= last) continue
    // A computed piece may supply the separator itself (`--password${SEP}hunter2` with `SEP='='`) or the name
    // (`--${KEY}${SEP}hunter2`): from the key's first computed piece, the rest of the key is masked (and the value after a
    // real `=`/`:`) when the static part before it names a credential, or when a flag's name goes on after it.
    const computedAt = key.search(COMPUTED_PIECE_RE)
    const staticTail = computedAt >= 0 && key.slice(computedAt).replace(COMPUTED_PIECES_RE, '') !== ''
    // A long flag computed whole (`--${KEY} hunter2`) may name a credential and take the next word; a short one
    // (`ls -$OPTS dir`) is an option bundle.
    const computedLongFlag = computedAt === 0 && dash === '--' && /^\s+$/.test(sep)
    if (computedAt >= 0 && ((computedAt > 0 && isCredentialKey(key.slice(0, computedAt))) || (dash && staticTail) || computedLongFlag)) {
      // A flag whose name ends in the computed piece (`--password${X} hunter2`) takes its value from the next word.
      const nextWord = dash && !staticTail && /^\s+$/.test(sep)
      const end = /[=:]/.test(sep) || nextWord ? shellWordEnd(text, keyEnd, quoteAt(keyEnd), closeOf) : m.index + dash.length + key.length
      if (end <= last) continue
      out += `${text.slice(last, m.index + dash.length + computedAt)}***${nextWord ? `${sep}***` : ''}`
      last = end
      continue
    }
    // A key the shell computes from its first piece (`--$(printf password)=`, `--${KEY}=`, a header `${HEADER}: x`) is one
    // only with `=` or a `:` and a space: `$HOST:$PORT`, `-$OPTS dir` and a Markdown `` `code`: `` are not assignments. A
    // leading backtick needs a flag besides.
    const computedStart = /^(?:\$[({A-Za-z_0-9@*#?$!-]|\$'(?=[^'\s=:]*\\)|\x60|\{)/.test(key)
    // A `-H`/`--header` argument is a header even with the value tight against its colon (`-H "${HEADER}:Basic x"`).
    const headerArg = sep.startsWith(':') && /(?:^|\s)(?:-H|--header)[ \t]*["']?$/.test(text.slice(Math.max(0, m.index - 16), m.index))
    if (computedStart && ((!/=|:\s/.test(sep) && !headerArg) || (key.startsWith('\x60') && !dash)) && sep) continue
    // A substitution the key grammar cannot parse (`$(` nested or quoted, `${` nested) may still build a credential name:
    // fail closed to the end of the text, as `shellWordEnd` does for a substitution in a value. An unclosed backtick or a
    // nested brace expansion does so only after a flag: in prose a backtick is a Markdown code span's close
    // (`` `code` ``). A backtick piece inside a key has no outer spaces, so the prose between two code spans
    // (`` ` and ` ``) is never read as one.
    if (!sep && ((/^\$[({]/.test(text.slice(keyEnd, keyEnd + 2)) && (dash || !computedStart)) || (dash && /^[\x60{]/.test(text[keyEnd] ?? '')))) {
      out += `${text.slice(last, keyEnd)}***`
      last = text.length
      break
    }
    // No separator: the identifier is matched whole anyway, so the scan never restarts inside it (`a'a'a'…` stays linear).
    if (!sep) continue
    // Prose (`secret sauce`): a bare space only separates a CLI flag from its value.
    if (!/[=:]/.test(sep) && !dash) continue
    const credentialKey = isCredentialKey(key)
    const basicPair = !dash && sep.includes('=') && BASIC_PAIR_NAME_RE.test(key) && !credentialKey
    // A key with a substitution or variable piece may name a credential once the shell expands it: fail closed.
    if (!computedStart && !DYNAMIC_KEY_PIECE_RE.test(key) && !credentialKey && !basicPair) continue
    const valueStart = m.index + head.length
    // A bare `Authorization: <scheme> <credential>` header is `AUTH_HDR_RE`'s (decided before scanning the value).
    if (/authorization$/i.test(key) && /^:\s*$/.test(sep) && !/^\$?["']/.test(text.slice(valueStart, valueStart + 2))) continue
    const query = /[?&]/.test(text[m.index - 1] ?? '') && sep === '='
    // A URL query parameter's value ends at the next `&` or `#` inside its shell word (`?token=foo'bar&x=1` passes
    // `foobar`). The URL's word end is shared by its parameters, so many parameters still scan it once.
    const wordEnd = query && valueStart < queryWordEnd ? queryWordEnd : shellWordEnd(text, valueStart, quoteAt(valueStart), closeOf)
    if (query) queryWordEnd = wordEnd
    const queryCut = query ? text.slice(valueStart, wordEnd).search(/[&#]/) : -1
    let valueEnd = queryCut === -1 ? wordEnd : valueStart + queryCut
    // An `Authorization` header `AUTH_HDR_RE` cannot read (`Authorization : Basic x`, `'Authoriz'ation': Basic x`): its
    // scheme word and the credential after it are masked together.
    if (!query && sep.includes(':') && /authorization$/i.test(dequote(key)) && AUTH_SCHEME_WORD_RE.test(text.slice(valueStart, valueEnd))) {
      AUTH_SCHEME_GAP_RE.lastIndex = valueEnd
      if (AUTH_SCHEME_GAP_RE.exec(text)) valueEnd = shellWordEnd(text, AUTH_SCHEME_GAP_RE.lastIndex, quoteAt(AUTH_SCHEME_GAP_RE.lastIndex), closeOf)
    }
    const value = text.slice(valueStart, valueEnd)
    const inner = shellWordInner(value)
    const quoted = /["']/.test(value)
    // Nothing to mask: empty or already masked.
    if (!inner.trim() || inner === '***') continue
    if (weakCookieKey(key) && !cookieKeyValue(inner)) continue
    if (basicPair) {
      const pair = /^([A-Za-z0-9._~-]{2,}):([^/@]+)$/s.exec(shellDequote(value))
      if (!pair) continue
      const quotedPair = splitQuoted(value)
      out += text.slice(last, valueStart) + `${quotedPair?.open ?? ''}${pair[1]}:***${quotedPair?.close ?? ''}`
      last = valueEnd
      continue
    }
    // `ENV_RE` masks an unquoted upper-case `KEY=value` it covers when the whole value is one plain `\S+` token.
    if (!quoted && sep.includes('=') && !sep.includes('+') && key === key.toUpperCase() && !/["'\\$`]/.test(key) && ENV_KEY_NAME_RE.test(key) && !CRED_STRONG_KEY_END_RE.test(dequote(key)) && /[A-Za-z0-9]/.test(inner) && /^[^\s\\]+$/.test(value)) continue
    // Fully masked: keep a JSON string's delimiters even when its contents contain escaped quotes.
    const jsonString = sep.startsWith('"') && sep.includes(':') && splitQuoted(value)?.open === '"'
    out += text.slice(last, valueStart) + (jsonString ? '"***"' : /^[[{(]/.test(value) ? '***' : maskShellWord(value))
    last = valueEnd
  }
  return out + text.slice(last)
}

/**
 * `curl -u user:secret` (also `-uuser:secret`, `--user user:secret`, `-U` / `--proxy-user`): the whole argument is read
 * with the shell-word scanner, and everything after its first `:` is masked. A single quoted pair keeps its quotes
 * (`"bob:***"`).
 */
function redactUserFlags(text: string, unquotedKeysOnly = false): string {
  let out = ''
  let last = 0
  const quoteAt = quoteTracker(text)
  const closeOf = enclosingClose(text)
  USER_FLAG_RE.lastIndex = 0
  for (let m = USER_FLAG_RE.exec(text); m; m = USER_FLAG_RE.exec(text)) {
    if (unquotedKeysOnly && quoteAt(m.index)) continue
    const wordStart = m.index + m[0].length
    const wordEnd = shellWordEnd(text, wordStart, quoteAt(wordStart), closeOf)
    const word = text.slice(wordStart, wordEnd)
    // One quoted pair (`"bob:pw"`) is split inside its quotes; otherwise the word's first `:` separates user and secret
    // (`'bob':'pw'`, `bob:'pw'`).
    const quoted = splitQuoted(word)
    const body = quoted ? quoted.inner : word
    const colon = body.indexOf(':')
    // No literal `:`, but an expansion may supply it (`bob${SEP}hunter2`): literal text after it may be the password.
    const at = colon === -1 ? firstExpansion(word) : -1
    if (at >= 0 && expansionEnd(word, at) < word.length) {
      out += `${text.slice(last, wordStart)}${word.slice(0, at)}***`
      last = wordEnd
      USER_FLAG_RE.lastIndex = Math.max(wordEnd, USER_FLAG_RE.lastIndex)
      continue
    }
    const secret = colon === -1 ? '' : body.slice(colon + 1)
    if (!secret || secret === '***' || shellWordInner(secret) === '***') continue
    const prefix = body.slice(0, colon + 1)
    const open = quoted ? '' : quoteTracker(prefix)(prefix.length)
    const close = open && !quoteTracker(body)(body.length) ? open.slice(-1) : ''
    const masked = quoted ? `${quoted.open}${prefix}***${quoted.close}` : `${prefix}${maskShellWord(secret)}${close}`
    out += text.slice(last, wordStart) + masked
    last = wordEnd
    USER_FLAG_RE.lastIndex = Math.max(wordEnd, USER_FLAG_RE.lastIndex)
  }
  return out + text.slice(last)
}

/**
 * Flags whose value is a secret only for one command (elsewhere a bare `-p` is a port or a path): `separate` flags take the
 * next word, `attached` ones the rest of their own (`mysql -phunter2`, where a lone `-p` prompts). `login`: only when the
 * subcommand is `login` (`docker login`, `helm registry login`), not a later word (`docker run image login -p x`). `stop`:
 * the options end at the first operand, the command run (`sshpass -p pw ssh -p 2222 h`), past the values of `values` flags.
 * `percent`: the secret follows a `%` (`bob%pw`). `switches`: global options known to take no value, so the word after one
 * may be the subcommand (`docker --debug run login -p x`).
 */
interface CommandFlags { separate?: string[]; attached?: string[]; login?: true; switches?: string[]; values?: string[]; stop?: true; percent?: true }
const REGISTRY_LOGIN: CommandFlags = { separate: ['-p'], attached: ['-p'], login: true, switches: ['-D', '--debug', '--tls', '--tlsverify', '-r', '--remote', '--syslog'] }
const MYSQL: CommandFlags = { attached: ['-p'] }
const COMMAND_FLAGS: Record<string, CommandFlags> = {
  docker: REGISTRY_LOGIN, podman: REGISTRY_LOGIN, buildah: REGISTRY_LOGIN, nerdctl: REGISTRY_LOGIN, skopeo: REGISTRY_LOGIN, oras: REGISTRY_LOGIN, helm: REGISTRY_LOGIN,
  mysql: MYSQL, mysqladmin: MYSQL, mysqldump: MYSQL, mysqlimport: MYSQL, mysqlshow: MYSQL, mysqlcheck: MYSQL, mysqlslap: MYSQL, mysql_upgrade: MYSQL, mysqlbinlog: MYSQL, mysqlsh: MYSQL,
  mariadb: MYSQL, 'mariadb-admin': MYSQL, 'mariadb-dump': MYSQL, 'mariadb-import': MYSQL, 'mariadb-show': MYSQL, 'mariadb-check': MYSQL, 'mariadb-slap': MYSQL, 'mariadb-upgrade': MYSQL, 'mariadb-binlog': MYSQL,
  sshpass: { separate: ['-p'], attached: ['-p'], values: ['-f', '-d', '-P'], stop: true },
  'redis-cli': { separate: ['-a', '--pass'] },
  smbclient: { separate: ['-U', '--user'], attached: ['-U', '--user='], percent: true },
}
/**
 * A known command's name as a word: bare, after a path, a listed argv element, or composed by quotes (`do"cker"`); or a
 * word the shell computes in whole or part (`$CLIENT`, `$(echo $(which mysql))`, `` `printf docker` ``, `my${EMPTY}sql`),
 * which may name any of them wherever it stands (`sudo -u root $CLIENT -ppw`). A computed word is matched whole when its
 * pieces are flat, so a quoted one reads as a listed element; otherwise up to its first expansion, and read from there.
 */
/** A parameter, substitution or backtick piece of a word; a name is read whole, so a word splits into pieces one way only. */
const EXPANSION = String.raw`\$[A-Za-z_][A-Za-z0-9_]*(?![A-Za-z0-9_])|\$\{[^{}\n]*\}|\$\([^()\n]*\)|\x60[^\x60\n]*\x60`
const COMMAND_FLAG_RE = new RegExp(String.raw`(?<![^\s;&|()\x60'"/,[\\])(?:(?:${Object.keys(COMMAND_FLAGS).map((name) => name.replaceAll(/(?<=.)(?=.)/g, String.raw`["'\\]*`)).join('|')}|[\w./-]*(?:${EXPANSION})(?:[\w./-]|${EXPANSION})*)(?=[\s;&|)'",\]]|$)|[\w./-]*(?=\$[({A-Za-z_]|\x60))`, 'g')
/** Every command's flags, for an executable the shell computes. */
const ALL_COMMAND_FLAGS = [...new Set(Object.values(COMMAND_FLAGS))]
const COMMAND_FLAG_TEST_RE = new RegExp(COMMAND_FLAG_RE.source)

/**
 * For an argv (`words` as the programs receive them), the words holding a command's secret, each with the offset it starts
 * at. Every known command named so far is read at once, so a wrapper's operand naming one (`sudo -u mysql docker login -p
 * pw`) does not hide the command it runs.
 */
function commandFlagMasks(words: readonly string[]): Map<number, number> {
  const masks = new Map<number, number>()
  const states = new Map<CommandFlags, { active: boolean; next: number }>()
  const secret = (flags: CommandFlags, index: number, value: string | undefined, from: number): void => {
    if (value === undefined) return
    const at = flags.percent ? value.indexOf('%', from) + 1 : from
    if ((at || !flags.percent) && value.slice(at) && value.slice(at) !== '***') masks.set(index, at)
  }
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!
    for (const [flags, state] of states) {
      if (i < state.next) continue
      if (!state.active) {
        // The subcommand is the first operand past the options; one right after a bare option may be its value. One the shell
        // computes (`docker "$ACTION" -p pw`) may be `login`.
        if (word === 'login' || /[$`]/.test(word)) state.active = true
        else if (!word.startsWith('-') && word !== 'registry' && !(/^-[^=]*$/.test(words[i - 1]!) && !flags.switches?.includes(words[i - 1]!))) states.delete(flags)
        continue
      }
      if (flags.separate?.includes(word)) { secret(flags, i + 1, words[i + 1], 0); state.next = i + 2; continue }
      const prefix = flags.attached?.find((p) => word.length > p.length && word.startsWith(p))
      if (prefix !== undefined) { secret(flags, i, word, prefix.length + (word[prefix.length] === '=' ? 1 : 0)); continue }
      if (flags.values?.includes(word)) { state.next = i + 2; continue }
      if (flags.stop && !word.startsWith('-')) states.delete(flags)
    }
    const name = word.slice(word.lastIndexOf('/') + 1)
    // A command named again (`docker login docker -p pw`, a host) keeps the state it is in. A word the shell computes may
    // be the executable (`sudo -u root $CLIENT -ppw`), so it may be any known command.
    const named = Object.hasOwn(COMMAND_FLAGS, name) ? [COMMAND_FLAGS[name]!] : !word.startsWith('-') && /[$`]/.test(word) ? ALL_COMMAND_FLAGS : []
    for (const flags of named) if (!states.has(flags)) states.set(flags, { active: !flags.login, next: i + 1 })
  }
  return masks
}

/** `raw`, a shell word reading `plain`, masked from `plain`'s offset `from`; a word whose kept part is not literal is masked whole. */
function maskWordFrom(raw: string, plain: string, from: number): string {
  if (!from) return maskShellWord(raw)
  const kept = plain.slice(0, from)
  const quoted = splitQuoted(raw)
  if (quoted?.inner.startsWith(kept)) return `${quoted.open}${kept}***${quoted.close}`
  return raw.startsWith(kept) ? kept + maskShellWord(raw.slice(from)) : maskShellWord(raw)
}

/** A redirection operator, with its file descriptor. */
const REDIRECT_RE = /[0-9]*(?:&>>?|<<<|<<-?|<>|>>|>&|<&|>\||[<>])/y
/**
 * The words of the simple command (or `list`ed argv) at `from`, up to a shell metacharacter, the line end, a list's close
 * or the close of the `enclosing` quote, and where the scan stopped. An unterminated quote ends the command with its word.
 * Only a list's elements end at `,`, `]` or `}`; in a shell word they are ordinary characters (`-phunter,2`).
 */
function commandWords(text: string, from: number, enclosing: string, list: boolean): { spans: [number, number][]; end: number } {
  const spans: [number, number][] = []
  const [gap, close] = list ? [/[ \t,<>]/, /[\n;&|()\]}]/] : [/[ \t]/, /[\n;&|()]/]
  // A word ends only where the scan can step on (a gap, a redirection) or the command ends, so it always advances. Other
  // whitespace (`\r`, a no-break space) is part of the word, as the shell reads it, so a secret holding one is masked whole.
  const stop = new RegExp(`${gap.source}|${close.source}|[<>]`)
  let i = from
  let redirect = false
  for (;;) {
    while (i < text.length && gap.test(text[i]!)) i += 1
    // A redirection and its target (`</dev/null`, `2> /tmp/e`, `2>&1`) are no argument: the shell removes them.
    REDIRECT_RE.lastIndex = i
    if (!list && i < text.length && text[i] !== enclosing && REDIRECT_RE.test(text)) { i = REDIRECT_RE.lastIndex; redirect = true; continue }
    if (i >= text.length || text[i] === enclosing || close.test(text[i]!)) return { spans, end: i }
    const start = i
    while (i < text.length && text[i] !== enclosing && !stop.test(text[i]!)) {
      const c = text[i]!
      if (c === '\\') i += 2
      else if ((c === "'" || c === '"') && c !== enclosing) {
        // A quote groups across newlines, and an inner quote of the other kind (`sh -c "mysql -p'a b'"`) groups for the shell
        // that runs the command.
        let k = i + 1
        while (k < text.length && text[k] !== c && text[k] !== enclosing) k += c === '"' && text[k] === '\\' ? 2 : 1
        // An unterminated quote runs to the text end (or the enclosing close); its word is still read, so its secret is masked.
        if (text[k] !== c) { spans.push([start, Math.min(k, text.length)]); return { spans, end: Math.min(k, text.length) } }
        i = k + 1
      } else if (c === '`' || (c === '$' && (text[i + 1] === '(' || text[i + 1] === '{'))) {
        // A substitution is part of its word (`-p$(printf pw)`), spaces and nested ones included.
        const [open, close] = c === '`' ? ['', '`'] : [text[i + 1]!, text[i + 1] === '(' ? ')' : '}']
        let k = i + 1
        for (let depth = 1; k < text.length && text[k] !== enclosing; k += 1) {
          if (text[k] === close && (depth -= 1) === 0) break
          if (text[k] === open && k > i + 1) depth += 1
        }
        if (text[k] !== close) { spans.push([start, Math.min(k, text.length)]); return { spans, end: Math.min(k, text.length) } }
        i = k + 1
      } else i += 1
    }
    if (!redirect) spans.push([start, Math.min(i, text.length)])
    redirect = false
  }
}

/**
 * `COMMAND_FLAGS` secrets in shell text and listed argv text (`['mysql', '-phunter2']`). A quoted word that holds a known
 * command (`sh -c 'mysql -phunter2'`) is read as a command of its own.
 */
function redactCommandFlags(text: string, unquotedCommandsOnly = false): string {
  // Every flag starts with a hyphen; ANSI-C escapes can also supply that byte.
  if (!/[-\\]/.test(text)) return text
  let out = ''
  let last = 0
  const quoteAt = quoteTracker(text)
  const re = new RegExp(COMMAND_FLAG_RE)
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const quote = quoteAt(m.index).slice(-1)
    if (unquotedCommandsOnly && quote) { re.lastIndex = Math.max(re.lastIndex, m.index + 1); continue }
    // A listed element (`'mysql',`) is read from its opening quote; a command inside a quoted argument ends at its close.
    let listed = quote !== '' && text[m.index + m[0].length] === quote
    // A computed word matched only to its first expansion (`"$(echo $(which docker))"`) is listed when it fills its quotes.
    if (!listed && quote && text[m.index - 1] === quote) {
      const probe = commandWords(text, m.index, quote, false)
      listed = probe.spans.length === 1 && text[probe.end] === quote
    }
    const { spans, end } = commandWords(text, listed ? text.lastIndexOf(quote, m.index) : m.index, listed ? '' : quote, listed)
    const words = spans.map(([start, stop]) => shellDequote(text.slice(start, stop)))
    const masks = commandFlagMasks(words)
    for (const [k, [start, stop]] of spans.entries()) {
      if (start < last) continue
      const raw = text.slice(start, stop)
      const from = masks.get(k)
      // A nested command is a quoted or substituted word with a space, strictly inside this text.
      const nested = (listed || !quote) && raw.length < text.length && /['"]|\$\(|\x60/.test(raw) && /\s/.test(raw) && COMMAND_FLAG_TEST_RE.test(raw)
      const replaced = from !== undefined ? maskWordFrom(raw, words[k]!, from) : nested ? redactCommandFlags(raw, unquotedCommandsOnly) : raw
      if (replaced === raw) continue
      out += text.slice(last, start) + replaced
      last = stop
    }
    re.lastIndex = Math.max(end, re.lastIndex, m.index + 1)
  }
  return out + text.slice(last)
}

/**
 * Header credentials (`AUTH_HDR_RE`, `BEARER_RE`: a head group, then the credential). A parameterized credential is masked
 * whole; a single credential is read to the end of its shell word, so an adjacent quoted piece (`Bearer foo'bar`, which
 * the shell passes as `foobar`) is masked with it.
 */
function redactHeaderCredentials(text: string, re: RegExp): string {
  let out = ''
  let last = 0
  const quoteAt = quoteTracker(text)
  const closeOf = enclosingClose(text)
  re.lastIndex = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const [whole, head = '', token = ''] = m
    const start = m.index + head.length
    const matchEnd = m.index + whole.length
    let masked: string
    let end = matchEnd
    if (/^[A-Za-z0-9_-]+=/.test(token)) masked = '***'
    else {
      end = Math.max(matchEnd, shellWordEnd(text, start, quoteAt(start), closeOf))
      masked = end === matchEnd && !/["'\\]/.test(token) ? mask(token) : maskShellWord(text.slice(start, end))
    }
    out += text.slice(last, start) + masked
    last = end
    re.lastIndex = Math.max(end, re.lastIndex)
  }
  return out + text.slice(last)
}

/** Stands in for a quoted or escaped space in a dequoted word, so the rules read it as part of one token. */
const WORD_SPACE = '\u2423'

/**
 * A shell word as the program receives it: quotes and `$` quote prefixes removed, escapes resolved (ANSI-C escapes
 * decoded), and a quoted or escaped space kept inside the token as `WORD_SPACE`.
 */
/** An ANSI-C `$'…'` escape after its backslash (at `j`): the character Bash decodes and how many characters it spans. */
function ansiEscape(word: string, j: number): [string, number] {
  const c = word[j]!
  const named: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }
  if (named[c] !== undefined) return [named[c], 1]
  const hex = (max: number): string => /^[0-9A-Fa-f]+/.exec(word.slice(j + 1, j + 1 + max))?.[0] ?? ''
  if (c === 'x' || c === 'u' || c === 'U') {
    const digits = hex(c === 'x' ? 2 : c === 'u' ? 4 : 8)
    if (digits) return [String.fromCodePoint(Math.min(parseInt(digits, 16), 0x10ffff)), 1 + digits.length]
  }
  const octal = /^[0-7]{1,3}/.exec(word.slice(j, j + 3))?.[0]
  if (octal) return [String.fromCharCode(parseInt(octal, 8) & 0xff), octal.length]
  if (c === 'c' && j + 1 < word.length) return [String.fromCharCode(word.charCodeAt(j + 1) & 0x1f), 2]
  return [`\\${c}`, 1]
}

function shellDequote(word: string): string {
  let out = ''
  let quote = ''
  for (let i = 0; i < word.length; i += 1) {
    const c = word[i]!
    // ANSI-C `$'…'`: escapes are decoded (`\x3d` is `=`), so an escaped key name or delimiter reads as the program's.
    if (!quote && c === '$' && word[i + 1] === "'") {
      for (i += 2; i < word.length && word[i] !== "'"; i += 1) {
        let ch = word[i]!
        if (ch === '\\' && i + 1 < word.length) {
          const [decoded, span] = ansiEscape(word, i + 1)
          ch = decoded
          i += span
        }
        out += /\s/.test(ch) ? WORD_SPACE : ch
      }
      continue
    }
    if (!quote && c === '$' && word[i + 1] === '"') continue
    if (!quote && (c === "'" || c === '"')) quote = c
    else if (quote && c === quote) quote = ''
    else if (c === '\\' && quote !== "'" && i + 1 < word.length) {
      i += 1
      const escaped = word[i]!
      // A line continuation (`\` then a newline) is removed, joining the word's pieces.
      if (escaped !== '\n') out += /\s/.test(escaped) ? WORD_SPACE : escaped
    } else out += quote && /\s/.test(c) ? WORD_SPACE : c
  }
  return out
}

/** A text's word tokens, counted. */
function tokenCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const token of text.split(/[^\p{L}\p{N}_]+/u)) if (token) counts.set(token, (counts.get(token) ?? 0) + 1)
  return counts
}

/** Whether `got` shows a whole token of `plain` more often than `wanted` does: a credential the rules masked in `wanted` survives. */
function revealsMore(plain: string, got: string, wanted: string, counts = tokenCounts): boolean {
  const source = counts(plain)
  const allowed = counts(wanted)
  for (const [token, count] of counts(got)) if (source.has(token) && count > (allowed.get(token) ?? 0)) return true
  return false
}

/** The index of a shell word's first parameter or command expansion outside single and ANSI-C quotes (`-1` if none). */
function firstExpansion(word: string, from = 0): number {
  let quote = ''
  for (let i = from; i < word.length; i += 1) {
    const c = word[i]!
    if (quote === "'") { if (c === "'") quote = ''; continue }
    if (c === '\\') { i += 1; continue }
    if (!quote && c === '$' && word[i + 1] === "'") {
      for (i += 2; i < word.length && word[i] !== "'"; i += word[i] === '\\' ? 2 : 1);
      continue
    }
    if (c === '"') quote = quote ? '' : '"'
    else if (!quote && c === "'") quote = "'"
    else if (c === '`' || (c === '$' && /[({A-Za-z_0-9@*#?$!-]/.test(word[i + 1] ?? ''))) return i
  }
  return -1
}

/**
 * A word whose expansion may supply a delimiter, masked from where the expansion could reveal a credential: after a
 * credential key (`--password"${SEP}"hunter2`), or in a URL's authority after a `:` and non-port text
 * (`https://bob:hunter2${AT}host`). `null` when neither applies (`$HOST:8080`, `$USER:$PASS@host`, `--token-file=$HOME`).
 */
function redactExpansionWord(word: string, at: number): string | null {
  // Only a quoted expansion after the key: an unquoted one is the computed-key rules' (`--password${SEP}x`).
  const before = shellDequote(word.slice(0, at)).replaceAll(WORD_SPACE, ' ')
  const key = /(?:^|[^A-Za-z0-9_.[\]-])-{0,2}([A-Za-z0-9_][A-Za-z0-9_.[\]-]*)[=:]?$/.exec(before)
  if (key && /["']/.test(word.slice(0, at)) && isCredentialKey(key[1]!)) return `${word.slice(0, at)}***`
  const url = /:\/\/([^\s/]*)/.exec(word)
  if (!url) return expansionBeforeAt(word)
  const authEnd = url.index + url[0].length
  const authStart = authEnd - url[1]!.length
  const inAuthority = firstExpansion(word.slice(authStart, authEnd))
  if (inAuthority < 0) return expansionBeforeAt(word)
  const expansion = authStart + inAuthority
  const colon = word.lastIndexOf(':', expansion - 1)
  if (colon >= authStart && /[^0-9]/.test(word.slice(colon + 1, expansion))) return `${word.slice(0, colon + 1)}***${word.slice(authEnd)}`
  // The expansion may supply the user/password `:` itself (`bob${SEP}hunter2@host`): static text between it and a later
  // `@` or expansion may be a password (`$HOST:8080`, `$SUB.example.com` and `${U}:${P}@` hold none).
  const after = expansionEnd(word, expansion)
  const stop = word.slice(after, authEnd).search(/\\?@|\$[({A-Za-z_0-9@*#?$!-]|`/)
  if (stop <= 0 || !/[^:]/.test(word.slice(after, after + stop))) return expansionBeforeAt(word)
  return word[after + stop] === '$' || word[after + stop] === '`' ? `${word.slice(0, expansion)}***${word.slice(authEnd)}` : `${word.slice(0, expansion)}***${word.slice(after + stop)}`
}

/**
 * Literal text between a word's last expansion before its `@` and that `@` (`${SCHEME}${USER}hunter2@host`): the
 * expansions may supply the scheme and the user/password `:`, so it may be a password (`${U}:${P}@`, `$HOME/a@b` hold
 * none).
 */
function expansionBeforeAt(word: string): string | null {
  const atSign = word.search(/\\?@/)
  if (atSign <= 0) return null
  let last = -1
  for (let k = firstExpansion(word); k >= 0 && k < atSign; k = firstExpansion(word, expansionEnd(word, k))) last = k
  if (last < 0) return null
  const end = expansionEnd(word, last)
  const segment = word.slice(end, atSign)
  if (!segment || !/[^:]/.test(segment) || /[\s/]/.test(segment)) return null
  // A literal `:` in it separates a visible user from the password (`${SCHEME}bob:hunter2@`).
  const keep = end + segment.indexOf(':') + 1
  return `${word.slice(0, keep)}***${word.slice(atSign)}`
}

/** The end (exclusive) of the parameter or command expansion starting at `i`. */
function expansionEnd(word: string, i: number): number {
  const next = word[i + 1] ?? ''
  const close = (c: string, from: number): number => { const k = word.indexOf(c, from); return k === -1 ? word.length : k + 1 }
  if (word[i] === '`') return close('`', i + 1)
  if (next === '{') return close('}', i + 2)
  if (next === '(') {
    let depth = 0
    for (let k = i + 1; k < word.length; k += 1) {
      if (word[k] === '(') depth += 1
      else if (word[k] === ')' && --depth === 0) return k + 1
    }
    return word.length
  }
  if (/[A-Za-z_]/.test(next)) return i + 1 + (/^[A-Za-z0-9_]*/.exec(word.slice(i + 1))?.[0].length ?? 0)
  return i + 2
}

/** Decode JSON/Python-repr URL strings and replace only changed literals, retaining their quote style and cap. */
function redactSerializedUrls(text: string): string {
  if (!/["']/.test(text)) return text
  let out = ''
  let last = 0
  for (let i = 0; i < text.length; ) {
    if ((text[i] !== '"' && text[i] !== "'") || isProseApostrophe(text, i)) { i += 1; continue }
    const start = i
    const quote = text[i]!
    i += 1
    while (i < text.length && text[i] !== quote) i += text[i] === '\\' ? 2 : 1
    const contentEnd = Math.min(i, text.length)
    const closed = i < text.length
    i = Math.min(i + 1, text.length)
    // ANSI-C/gettext quoting owns its dollar prefix; other glued pieces belong to shell composition.
    const prefix = text[start - 1] === '$' ? start - 1 : start
    const before = text[prefix - 1] ?? ''
    const after = text[i] ?? ''
    if ((prefix > 0 && !SHELL_WORD_BOUNDARY_RE.test(before) && !/[[{=:,]/.test(before)) || (closed && i < text.length && !SHELL_WORD_BOUNDARY_RE.test(after) && !/[,\]}]/.test(after))) continue
    let value: unknown
    if (quote === '"' && closed) {
      try { value = JSON.parse(text.slice(start, i)) as unknown } catch { /* Python repr or a capped literal. */ }
    }
    if (typeof value !== 'string') {
      // The snapshot's repr uses common ANSI-C backslash escapes; its cap may omit the closing quote.
      let decoded = ''
      for (let at = start + 1; at < contentEnd; at += 1) {
        if (text[at] !== '\\' || at + 1 >= contentEnd) { decoded += text[at]!; continue }
        const escape = text[at + 1]!
        const [char, span] = escape === '/' && quote === '"' ? ['/', 1] as const
          : /['"\\abfnrtvxuU0-7]/.test(escape) ? ansiEscape(text, at + 1) : [`\\${escape}`, 1] as const
        decoded += char
        at += span
      }
      value = decoded
    }
    if (typeof value !== 'string' || !value.includes('://') || !value.includes('@')) continue
    let masked = redactBuiltinSensitive(value)
    const literal = text.slice(start + 1, contentEnd)
    if (literal !== value) {
      // Shell strings keep literal backslashes. Compare both readings before discarding an escape.
      let jsonLiteral = false
      try { JSON.parse(literal); jsonLiteral = true } catch { /* A plain command, not another serialization. */ }
      const rawMask = jsonLiteral ? redactBuiltinSensitive(literal) : redactRules(literal)
      if ((rawMask !== literal || masked !== value) && revealsMore(`${literal}\n${value}`, masked, rawMask, secretTokenCounts)) masked = '***'
    }
    if (masked === value) continue
    const encoded = JSON.stringify(masked).slice(1, -1)
    const body = quote === "'" ? encoded.replace(/\\"|'/g, (c) => c === "'" ? "\\'" : '"') : encoded
    out += text.slice(last, start) + quote + body + (closed ? quote : '')
    last = i
  }
  return out + text.slice(last)
}

/**
 * Shell words whose quoting or escapes compose a delimiter, key or credential (`--password'='x`, `bob:pw'@'host`): each
 * is redacted as the program receives it. When the word as written, once redacted, still shows a token the dequoted
 * redaction masks, the redacted dequoted form replaces it, so no quoting variant hides a credential from the rules. A
 * quoted flag is read with the value word after it (`'--password' x`). A single quoted argument and a data container
 * (JSON, a Python repr) are not composed words and keep their quoting. A word with an expansion is not what the program
 * receives once dequoted: it fails closed where the expansion may supply a delimiter (`redactExpansionWord`), and a
 * substitution is otherwise the computed-key rules'.
 */
function redactComposedWords(text: string): string {
  if (!SHELL_COMPOSITION_RE.test(text)) return text
  const closeOf = enclosingClose(text)
  const words: [start: number, end: number][] = []
  for (let i = 0; i < text.length; ) {
    if (/\s/.test(text[i]!)) { i += 1; continue }
    const end = Math.max(i + 1, shellWordEnd(text, i, '', closeOf))
    words.push([i, end])
    i = end
  }
  let out = ''
  let last = 0
  for (let k = 0; k < words.length; k += 1) {
    const [start, end] = words[k]!
    const word = text.slice(start, end)
    if (/^[[{(]/.test(word)) continue
    const at = firstExpansion(word)
    const expanded = at >= 0 ? redactExpansionWord(word, at) : null
    if (expanded !== null) {
      out += text.slice(last, start) + expanded
      last = end
      continue
    }
    if (!/["'\\]/.test(word) || /\$[({]|`/.test(word)) continue
    const glued = shellDequote(word)
    // A quoted flag (`'--password'`, `"--us"er`) takes its value from the next word: the two are read together.
    const next = words[k + 1]
    const flag = /^-[^=:]*$/.test(glued) && next !== undefined && /^[ \t]+$/.test(text.slice(end, next[0]))
    // A single quoted argument keeps its quoting, unless it is ANSI-C quoted with escapes (`$'--password\x3dx'`).
    if (!flag && (!/["'\\]/.test(word.slice(1)) || (splitQuoted(word) && !/\$'[^']*\\/.test(word)))) continue
    const spanEnd = flag ? next[1] : end
    const span = text.slice(start, spanEnd)
    const unit = flag ? `${glued} ${shellDequote(text.slice(next[0], next[1]))}` : glued
    // The leak check reads quoted spaces as spaces (prose apostrophes pair up across words); the replacement keeps them
    // inside the token, so a quoted value is masked whole.
    const plain = unit.replaceAll(WORD_SPACE, ' ')
    // A composed command can keep quotes for its inner shell; inspect that strictly shorter reading too.
    const redact = plain.length < span.length && plain.includes('://') && plain.includes('@') ? redactBuiltinSensitive : redactRules
    const wanted = redact(plain)
    if (wanted === plain) continue
    const asWritten = shellDequote(redactRules(span)).replaceAll(WORD_SPACE, ' ')
    // Apply a composed flag's mask with its following value even when this span is safe in isolation: an outer header
    // rule may swallow the flag name before the full-text pass reaches that value.
    if (!flag && !revealsMore(plain, asWritten, wanted)) continue
    out += text.slice(last, start) + redact(unit).replaceAll(WORD_SPACE, ' ')
    last = spanEnd
    if (flag) k += 1
  }
  return out + text.slice(last)
}

/**
 * `NAME=` at a word start: an assignment wherever the shell may read one (after `;`, `{`, `then`, `export`, as a prefix
 * …). Reading more assignments than the shell runs only adds masks.
 */
const ASSIGNMENT_RE = /(?<![^\s;&|(){}!\x60])([A-Za-z_][A-Za-z0-9_]*)(\+?)=/g
/** `$NAME` or `${NAME}`; a parameter operator (`${NAME:-x}`, `${#NAME}`) is not a plain reference. */
const VAR_REF_RE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/y
const VAR_REFS_RE = new RegExp(VAR_REF_RE.source, 'g')
/** Blanks before the next word. */
const BLANK_RUN_RE = /[ \t]+(?=\S)/y
/** A builtin that takes `NAME=value` operands, quoted ones included (`export "KEY=x"`). */
const ASSIGNMENT_BUILTIN_RE = /(?<![^\s;&|(){}!\x60])(?:export|declare|typeset|readonly|local)(?=[ \t])/g

/** The end of the `$NAME` / `${NAME}` reference at `at`. */
const VAR_REF_END = (text: string, at: number): number => {
  VAR_REF_RE.lastIndex = at
  return VAR_REF_RE.exec(text) ? VAR_REF_RE.lastIndex : at + 1
}

/** An assignment the text makes: its value word, and from `at` on, `$name` is `value` (`undefined` once the shell computes it). */
interface Assignment { name: string; start: number; end: number; at: number; value: string | undefined; template?: string }

/**
 * The end of an assignment's value word, and whether it is literal (bare, quoted and escaped pieces) or a template that
 * also holds plain references (`$OPT`, `"${A}x"`). Any other expansion, a substitution or an unterminated quote makes it
 * neither, and the scan stops there, so no value is scanned twice.
 */
function assignedWord(text: string, start: number): { end: number; literal: boolean; template: boolean } {
  const unknown = (end: number): { end: number; literal: boolean; template: boolean } => ({ end, literal: false, template: false })
  if (text[start] === '(') return unknown(start)
  let template = false
  let i = start
  while (i < text.length) {
    const c = text[i]!
    if (/[\s;&|<>()]/.test(c)) break
    if (c === '\\') i += 2
    else if (c === '$' && text[i + 1] === "'") {
      let k = i + 2
      while (k < text.length && text[k] !== "'") k += text[k] === '\\' ? 2 : 1
      if (k >= text.length) return unknown(i)
      i = k + 1
    } else if (c === '$' || c === '`') {
      VAR_REF_RE.lastIndex = i
      if (c === '`' || !VAR_REF_RE.exec(text)) return unknown(i)
      template = true
      i = VAR_REF_RE.lastIndex
    } else if (c === "'") {
      const close = text.indexOf("'", i + 1)
      if (close === -1) return unknown(i)
      i = close + 1
    } else if (c === '"') {
      let k = i + 1
      while (k < text.length && text[k] !== '"') {
        if (text[k] === '`') return unknown(k)
        if (text[k] === '$') {
          VAR_REF_RE.lastIndex = k
          if (!VAR_REF_RE.exec(text)) return unknown(k)
          template = true
          k = VAR_REF_RE.lastIndex
        } else k += text[k] === '\\' ? 2 : 1
      }
      if (k >= text.length) return unknown(i)
      i = k + 1
    } else i += 1
  }
  return { end: Math.min(i, text.length), literal: !template, template }
}

/**
 * A template value (`"${A}x"`) with its references replaced through `lookup`, dequoted; `undefined` when a reference is
 * unknown or the value grows past `cap`.
 */
function expandTemplate(word: string, lookup: (name: string) => string | undefined, cap: number): string | undefined {
  let out = ''
  let last = 0
  let quote = ''
  for (let i = 0; i < word.length; i += 1) {
    const c = word[i]!
    if (c === '\\') i += 1
    else if (!quote && c === "'") i = Math.max(i, word.indexOf("'", i + 1))
    else if (!quote && c === '$' && word[i + 1] === "'") for (i += 2; i < word.length && word[i] !== "'"; i += word[i] === '\\' ? 2 : 1);
    else if (c === '"') quote = quote ? '' : '"'
    else if (c === '$') {
      VAR_REF_RE.lastIndex = i
      const ref = VAR_REF_RE.exec(word)
      const value = ref ? lookup(ref[1] ?? ref[2]!) : undefined
      if (value === undefined || out.length + value.length > cap) return undefined
      out += word.slice(last, i) + substitutedWord(value, quote)
      last = VAR_REF_RE.lastIndex
      i = last - 1
    }
  }
  return shellDequote(out + word.slice(last)).replaceAll(WORD_SPACE, ' ')
}

/**
 * The assignments (`NAME=value`) outside quotes, in text order. A value is one shell word, dequoted, or a template of
 * plain references; one with another expansion, a substitution or an append (`+=`) is unknown. One pass.
 */
function inlineAssignments(text: string): Assignment[] {
  const found: Assignment[] = []
  const quoteAt = quoteTracker(text)
  ASSIGNMENT_RE.lastIndex = 0
  for (let m = ASSIGNMENT_RE.exec(text); m; m = ASSIGNMENT_RE.exec(text)) {
    const start = m.index + m[0].length
    // An assignment inside a quoted argument, or after an escaped separator (`A=foo\;B=x` is one word), is text.
    if (quoteAt(m.index)) continue
    let escapes = 0
    for (let k = m.index - 2; k >= 0 && text[k] === '\\'; k -= 1) escapes += 1
    if (escapes % 2) continue
    const { end, literal, template } = assignedWord(text, start)
    const word = text.slice(start, end)
    // An append (`OPT+=u`) is a template of the previous value and the word.
    if (!literal && !template) found.push({ name: m[1]!, start, end, at: start, value: undefined })
    else if (m[2]) found.push({ name: m[1]!, start, end, at: end, value: undefined, template: `\${${m[1]!}}${word}` })
    else found.push({ name: m[1]!, start, end, at: end, value: literal ? shellDequote(word).replaceAll(WORD_SPACE, ' ') : undefined, ...(template ? { template: word } : {}) })
  }
  // A quoted operand of an assignment builtin (`export "KEY=--password"`) is an assignment too; the whole operand is its
  // value word.
  const closeOf = enclosingClose(text)
  const builtinAt = quoteTracker(text)
  ASSIGNMENT_BUILTIN_RE.lastIndex = 0
  for (let m = ASSIGNMENT_BUILTIN_RE.exec(text); m; m = ASSIGNMENT_BUILTIN_RE.exec(text)) {
    if (builtinAt(m.index)) continue
    let i = m.index + m[0].length
    for (;;) {
      while (text[i] === ' ' || text[i] === '\t') i += 1
      if (i >= text.length || /[;&|<>()\n#]/.test(text[i]!)) break
      const end = Math.max(i + 1, shellWordEnd(text, i, '', closeOf))
      const word = text.slice(i, end)
      const operand = /^\$?["']/.test(word) ? /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=([\s\S]*)$/.exec(shellDequote(word).replaceAll(WORD_SPACE, ' ')) : null
      if (operand && firstExpansion(word) >= 0) found.push({ name: operand[1]!, start: i, end, at: i, value: undefined })
      else if (operand?.[2]) found.push({ name: operand[1]!, start: i, end, at: end, value: undefined, template: `\${${operand[1]!}}${substitutedWord(operand[3]!, '')}` })
      else if (operand) found.push({ name: operand[1]!, start: i, end, at: end, value: operand[3] })
      i = end
    }
    ASSIGNMENT_BUILTIN_RE.lastIndex = Math.max(i, ASSIGNMENT_BUILTIN_RE.lastIndex)
  }
  return found.sort((a, b) => a.start - b.start)
}

/** The text with each shell comment (`#` at a word start, outside quotes, to the line end) replaced by spaces. */
function blankComments(text: string): string {
  let out = ''
  let last = 0
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!
    if (c === '\\' && quote !== "'") i += 1
    else if (quote) { if (c === quote.slice(-1)) quote = '' }
    else if (c === "'" || c === '"') quote = text[i - 1] === '$' && c === "'" ? "$'" : c
    else if (c === '#' && /^[\s;&|()]?$/.test(text[i - 1] ?? '')) {
      const end = text.indexOf('\n', i)
      const stop = end === -1 ? text.length : end
      out += text.slice(last, i) + ' '.repeat(stop - i)
      last = i = stop
    }
  }
  return last ? out + text.slice(last) : text
}

/**
 * A substituted value as the shell passes it: escaped inside `"…"`; outside, split into fields at blanks, each field
 * single-quoted unless it is plain.
 */
function substitutedWord(value: string, quote: string): string {
  if (quote) return value.replace(/["\\$`]/g, '\\$&')
  return value.split(/[ \t\n]+/).filter(Boolean).map((field) => (/^[\w.:/@%+,=-]*$/.test(field) ? field : `'${field.replaceAll("'", `'\\''`)}'`)).join(' ')
}

/** A substituted value's place in the expanded text, the assignment that defined it, and the value. */
type Span = [start: number, end: number, assignment: number, value: string]

/**
 * The text with each `$NAME` / `${NAME}` replaced by a value assigned to it earlier, outside single and ANSI-C quotes,
 * as the shell expands it, and where each substituted value sits in it. `pick` chooses among the name's assignments so
 * far (in text order, an unknown one included) and returns `-1` to leave the reference as written, as unknown names and
 * parameter operators are. One pass. A substitution past the size cap (a long value referenced many times) is left as
 * written, and its assignment is reported, as is each reference to a `watch`ed name.
 */
function expandAssignments(text: string, assignments: Assignment[], pick: (name: string, history: number[]) => number, watch = new Set<string>()): { expanded: string; spans: Span[]; overflow: Set<number>; watched: number[] } {
  const spans: Span[] = []
  const watched: number[] = []
  const overflow = new Set<number>()
  const history = new Map<string, number[]>()
  const cap = text.length * 2 + 4096
  // A template's value is resolved in this view when it takes effect.
  const resolved = new Map<number, string | undefined>()
  // ponytail: templates share one size budget; past it a template is unknown.
  let templateBudget = cap
  const valueOf = (n: number): string | undefined => (assignments[n]!.template === undefined ? assignments[n]!.value : resolved.get(n))
  let next = 0
  let quote = ''
  let out = ''
  let last = 0
  for (let i = 0; i < text.length; i += 1) {
    for (; next < assignments.length && assignments[next]!.at <= i; next += 1) {
      const { name, template } = assignments[next]!
      if (template !== undefined) {
        const value = expandTemplate(template, (ref) => { const refs = history.get(ref); const n = refs ? pick(ref, refs) : -1; return n >= 0 ? valueOf(n) : undefined }, templateBudget)
        templateBudget -= value?.length ?? 0
        resolved.set(next, value)
      }
      const past = history.get(name)
      if (past) past.push(next)
      else history.set(name, [next])
    }
    const c = text[i]!
    if (c === '\\') i += 1
    else if (!quote && c === "'") {
      const close = text.indexOf("'", i + 1)
      if (close === -1) break
      i = close
    } else if (!quote && c === '$' && text[i + 1] === "'") {
      for (i += 2; i < text.length && text[i] !== "'"; i += text[i] === '\\' ? 2 : 1);
    } else if (c === '"') quote = quote ? '' : '"'
    else if (c === '$') {
      VAR_REF_RE.lastIndex = i
      const ref = VAR_REF_RE.exec(text)
      const name = ref ? ref[1] ?? ref[2]! : ''
      if (watch.has(name)) watched.push(i)
      const assignment = ref && history.has(name) ? pick(name, history.get(name)!) : -1
      const value = assignment < 0 ? undefined : valueOf(assignment)
      if (value === undefined) continue
      const word = out.length + value.length > cap ? '' : substitutedWord(value, quote)
      if (!word && value) {
        overflow.add(assignment)
        continue
      }
      out += text.slice(last, i)
      spans.push([out.length, out.length + word.length, assignment, value])
      out += word
      last = VAR_REF_RE.lastIndex
      i = last - 1
    }
  }
  return { expanded: out + text.slice(last), spans, overflow, watched }
}

/** A word, and a shell-word unit (a run between shell and URL delimiters, `hunter2!!!`); `*` is a mask's. */
const SECRET_WORD_RE = /[\p{L}\p{N}_]+/gu
const SECRET_UNIT_RE = /[^\s'"`$\\=:@/;&|<>(){}[\],*]+/gu
const HAS_SECRET_UNIT_RE = new RegExp(SECRET_UNIT_RE.source, 'u')

/** A text's words and units, counted together. */
function secretTokenCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const re of [SECRET_WORD_RE, SECRET_UNIT_RE]) for (const [token] of text.matchAll(re)) counts.set(token, (counts.get(token) ?? 0) + 1)
  return counts
}

// Rules stay additive across concurrent snapshots and sidecar restarts: an older reply cannot undo a push.
const pluginPatterns = new Map<string, ReturnType<typeof compilePluginPattern>>()
const pluginPayloadPrefixes = { markers: new Set<string>(), stems: new Set<string>() }
let policyFingerprint = ''

function compilePluginPattern(pattern: string, prefix: string) {
  const literal = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let tokenOnly = true
  try {
    const tail = pattern.slice(prefix.length)
    // One terminal atom has no overlapping alternatives or variable suffix to backtrack through.
    const simple = /^(?:\[(?:\\.|[^\]\\])+\]|\.)((?:[+*?]|\{([0-9]+)(?:,([0-9]*))?\})?)$/.exec(tail)
    let source = literal
    let characterClass = false
    let portable = true
    for (let i = 0; i < tail.length; i += 1) {
      const char = tail[i]!
      if (char === '\\') {
        const escaped = tail[++i]
        // An unsupported rule can stop at whitespace only when every consuming part is known to be token-only.
        if (!escaped || !String.raw`wdSbBAZz\.^$*+?{}[]()|-`.includes(escaped)) tokenOnly = false
        // Python's Unicode classes, boundaries, anchors and numeric escapes have different JS semantics.
        if (!escaped || !String.raw`nrtfvx\.^$*+?{}[]()|-`.includes(escaped)) portable = false
        source += `\\${escaped}`
      } else {
        if (char < '!' || char > '~' || char === '^' || (char === '.' && !characterClass)) tokenOnly = false
        if (char === '[') characterClass = true
        else if (char === ']') characterClass = false
        // Python's dot excludes LF only; JS also excludes CR and the Unicode line/paragraph separators.
        source += char === '.' && !characterClass ? '[^\\n]' : char
      }
    }
    if (!pattern.startsWith(prefix)) { tokenOnly = false; throw new SyntaxError('Invalid plugin prefix') }
    // Bound failed work at each literal-prefix candidate, even when a rule asks for a huge minimum length.
    if (!portable || (tail && (!simple || Number(simple[2] ?? 0) > 256))) throw new SyntaxError('Unsupported plugin regex form')
    // Unicode mode refuses identity escapes that otherwise silently turn Python anchors into literal letters.
    return { prefix, regex: new RegExp(source, 'gu'), opaque: false }
  } catch {
    // The true match may be shorter than the fallback span, so retaining any of its head could expose it whole.
    return { prefix, regex: new RegExp(`${literal}${tokenOnly ? '\\S*' : '[\\s\\S]*'}`, 'gu'), opaque: true }
  }
}

export function applyRedactionPolicy(policy: RedactionPolicy): void {
  if (policy.fingerprint === policyFingerprint) return
  for (const { pattern, literal_prefix } of policy.patterns) {
    if (pluginPatterns.has(pattern)) continue
    pluginPatterns.set(pattern, compilePluginPattern(pattern, literal_prefix))
    if (!pluginPayloadPrefixes.markers.has(literal_prefix)) {
      pluginPayloadPrefixes.markers.add(literal_prefix)
      for (let n = 1; n < literal_prefix.length; n += 1) pluginPayloadPrefixes.stems.add(literal_prefix.slice(0, n))
    }
  }
  policyFingerprint = policy.fingerprint
  cache.clear()
  cacheBytes = 0
}

function redactPluginPatterns(text: string, builtin = text): string {
  if (!pluginPatterns.size) return builtin
  const spans: [number, number, string, boolean?][] = []
  const seen = new Map<string, number>()
  const collect = (shown: string, kept?: number[]): void => {
    for (const { prefix, regex, opaque } of pluginPatterns.values()) {
      if (!shown.includes(prefix)) continue
      for (const match of shown.matchAll(regex)) {
        const from = kept ? kept[match.index]! : match.index
        const to = kept ? kept[match.index + match[0].length - 1]! + 1 : match.index + match[0].length
        const key = `${from}:${to}`
        const duplicate = seen.get(key)
        if (duplicate !== undefined) { spans[duplicate]![3] ||= opaque; continue }
        seen.set(key, spans.length)
        spans.push([from, to, match[0], opaque])
      }
    }
  }
  collect(text)
  for (const gaps of SPLIT_VIEWS) {
    const view = splitView(text, gaps)
    if (view) collect(view.stripped, view.kept)
  }
  if (STRING_ANYWHERE_RE.test(text)) {
    const first = crossPayloadPrefixStarts(text, pluginPayloadPrefixes)[0]
    // Payload choices leave the true match boundary unknown; hide the remaining field after the earliest candidate.
    if (first) spans.push([first[0], text.length, '', true])
  }
  if (!spans.length) return builtin
  let target = text
  if (builtin !== text) {
    // The enclosing changed interval conservatively covers every built-in mask without parsing its display form.
    let start = 0
    let end = text.length
    let shownEnd = builtin.length
    while (start < end && start < shownEnd && text[start] === builtin[start]) start += 1
    while (end > start && shownEnd > start && text[end - 1] === builtin[shownEnd - 1]) { end -= 1; shownEnd -= 1 }
    if (spans.every(([from, to]) => to <= start || from >= end)) {
      const delta = builtin.length - text.length
      for (const span of spans) if (span[0] >= end) { span[0] += delta; span[1] += delta }
      target = builtin
    } else spans.push([start, end, '', true])
  }
  // A union touching another rule must not re-expose characters one of its members would hide completely.
  return maskSpans(target, spans, (token, opaque, overlaps) => opaque || overlaps > 1 ? '***' : mask(token.replace(CONTROL_CHARS_RE, '')))
}

export function redactSensitive(text: string): string {
  return redactPluginPatterns(text, redactBuiltinSensitive(text))
}

/**
 * Threat model: the redactor reads only the tool's text. Variables the text itself assigns (`SEP=:; curl -u bob${SEP}x`)
 * are resolved in text order; shell control flow (conditionals, loops, functions, `read`, `unset`) is not modelled.
 * Variables from the environment or from earlier tool calls are unknown: the fail-closed rules (computed key tails, `-u`
 * expansions, URL authorities built from expansions) are the only guard for them, and a secret assembled entirely from
 * unknown variables can still be published.
 */
function redactBuiltinSensitive(text: string): string {
  if (!text) return text
  const redacted = redactShellText(text)
  // An escape sequence in a key or between a key and its value (`\x1b[1;31mAPI_KEY\x1b[m=…`, `pass\x1b[1mword …`) hides
  // it from the rules. A unit of the text the view without sequences masks anywhere is masked in the text's redaction,
  // wherever it still shows, removing a sequence inside one and keeping the rest.
  const stripped = text.replace(DISPLAY_GAPS_RE, '')
  if (stripped.length === text.length) return redacted
  const shown = redactShellText(stripped)
  const base = unitCounts(stripped)
  const shownCounts = unitCounts(shown)
  const view = splitView(redacted, DISPLAY_GAPS_RE)
  const plain = view?.stripped ?? redacted
  const at = (i: number): number => (view ? view.kept[i]! : i)
  const raw = unitCounts(plain)
  // Hidden by a redaction showing `counts`: fewer than the text holds, or fewer than another redaction shows (a value
  // equal to a mask made elsewhere, `ghp_ab...cdef`, fails closed). Only a unit of the text is masked, never a mask.
  const hides = (counts: Map<string, number>, other: Map<string, number>, unit: string): boolean => {
    const n = counts.get(unit) ?? 0
    return base.has(unit) && (n < base.get(unit)! || n < (other.get(unit) ?? 0))
  }
  // Masked units only blanks apart are one value (`'correct horse battery'`), masked whole so its word count stays hidden.
  const spans: [number, number, string][] = []
  let last = -1
  for (const m of plain.matchAll(MASK_OR_UNIT_RE)) {
    if (!hides(shownCounts, raw, m[0])) continue
    const end = at(m.index + m[0].length - 1) + 1
    if (last !== -1 && /^[ \t]+$/.test(plain.slice(last, m.index))) spans.at(-1)![1] = end
    else spans.push([at(m.index), end, m[0]])
    last = m.index + m[0].length
  }
  const out = spans.length ? maskSpans(redacted, spans, () => '***') : redacted
  // A credential of delimiters only (`Bear\x1b[1mer $$$$`) has no unit to mask: when the view shows fewer of a delimiter
  // than the text's redaction, the view's redaction is returned, without escape sequences, with each unit the text's
  // redaction hides masked in it too.
  const plainOut = out.replace(DISPLAY_GAPS_RE, '')
  const outCounts = delimiterCounts(plainOut)
  const viewCounts = delimiterCounts(shown)
  if (![...outCounts].some(([char, count]) => (viewCounts.get(char) ?? 0) < count)) return out
  const hidden = unitCounts(plainOut)
  return shown.replace(MASK_OR_UNIT_RE, (unit) => (hides(hidden, shownCounts, unit) ? '***' : unit))
}

const PRIVATE_KEY_MASK = '[REDACTED PRIVATE KEY]'
/** A private key's mask, as one unit (its words are no units of their own), or a `SECRET_UNIT_RE` unit. */
const MASK_OR_UNIT_RE = new RegExp(String.raw`\[REDACTED PRIVATE KEY\]|${SECRET_UNIT_RE.source}`, 'gu')

/** A text's `MASK_OR_UNIT_RE` units, counted. */
function unitCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const [unit] of text.matchAll(MASK_OR_UNIT_RE)) counts.set(unit, (counts.get(unit) ?? 0) + 1)
  return counts
}

/** A text's delimiters, `SECRET_UNIT_RE`'s but whitespace, counted outside the masks `***` and a private key's. */
function delimiterCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const [char] of text.replaceAll(PRIVATE_KEY_MASK, '').replace(/(?<!\*)\*{3}(?!\*)/g, '').matchAll(/['"`$\\=:@/;&|<>(){}[\],*]/g)) counts.set(char, (counts.get(char) ?? 0) + 1)
  return counts
}

function redactShellText(text: string): string {
  // Line continuations join their lines as the shell runs them (`--user \⏎ bob:pw`, `--pass\⏎word=x`): that view is
  // redacted, and a text with nothing to mask keeps its lines as written.
  const joined = text.replace(/\\\r?\n/g, '')
  let guarded = joined
  if (/["'\\`]|\$[({]/.test(joined)) {
    const input = redactConnectionStrings(redactPrivateKeys(joined))
    guarded = redactCommandFlags(redactUserFlags(redactCredentialParams(input, true), true), true)
    if (joined.includes('=')) guarded = restoreCodeEnvKeyLiterals(input, guarded)
  }
  const literals = guarded.includes('://') && guarded.includes('@') ? redactSerializedUrls(guarded) : guarded
  const out = redactRules(redactComposedWords(literals))
  const redacted = joined !== text && out === joined ? text : out
  if (!joined.includes('=') || !joined.includes('$')) return redacted
  // The views with the text's own assignments resolved only add masks to the redaction above, which keeps its own
  // fail-closed masks (an assignment the shell never runs, `false && KEY=x`, can unmask nothing): the whole value of an
  // assignment whose substitution a view masks, and every word and unit a view masks, wherever it appears.
  // Comments are blanked, keeping every position, so a quote in one (`# don't`) cannot hide what follows.
  const code = blankComments(joined)
  const assignments = inlineAssignments(code)
  const secretAssignments = new Set<number>()
  const secrets = new Set<string>()
  const delimiterSecrets = new Set<string>()
  const secretValues = new Set<string>()
  // Control flow is not modelled, so a reassigned name may hold any of its values, or an unknown one (`OPT=-u; false &&
  // OPT=echo`, `false && OPT=$(x)`). Besides the latest values, each combination of the reassigned names' values gets a
  // view: from its first assignment on, a name holds the chosen value.
  // Candidates are told apart by literal value, template text, or being unknown.
  const byName = new Map<string, Map<string, number>>()
  for (const [n, { name, value, template }] of assignments.entries()) {
    const values = byName.get(name) ?? new Map<string, number>()
    const key = value !== undefined ? `=${value}` : template !== undefined ? `$${template}` : '?'
    if (!values.has(key)) values.set(key, n)
    byName.set(name, values)
  }
  const reassigned = [...byName].filter(([, values]) => values.size > 1)
  // ponytail: past 8 combinations (2 in a text over 50k characters, to keep redaction fast), a word with a reassigned
  // name's reference fails closed instead.
  const budget = joined.length > 50_000 ? 2 : 8
  let combinations: Map<string, number>[] = [new Map<string, number>()]
  for (const [name, values] of reassigned) {
    combinations = combinations.flatMap((chosen) => [...values.values()].map((n) => new Map(chosen).set(name, n)))
    if (combinations.length > budget) break
  }
  const latest = (_: string, history: number[]): number => history.at(-1)!
  const views = [latest]
  const failClosed = combinations.length > budget
  if (reassigned.length && !failClosed) for (const chosen of combinations) views.push((name, history) => { const n = chosen.get(name); return n !== undefined && history.at(-1)! >= n ? n : history.at(-1)! })
  // Failing closed watches the reassigned names and, in text order, every name whose template refers to a watched one
  // (`ARG=$OPT`).
  // A name the text computes (`OPT=$(printf -- -u)`) is always watched.
  const watchedNames = new Set(failClosed ? reassigned.map(([name]) => name) : [])
  for (const { name, value, template } of assignments) if (value === undefined && template === undefined) watchedNames.add(name)
  if (watchedNames.size) for (const { name, template } of assignments) if (template !== undefined && [...template.matchAll(VAR_REFS_RE)].some((ref) => watchedNames.has(ref[1] ?? ref[2]!))) watchedNames.add(name)
  // Ranges of the text masked before redaction: secret assignment values, and words that fail closed.
  const masks: [start: number, end: number][] = []
  for (const [v, pick] of views.entries()) {
    const { expanded, spans, overflow, watched } = expandAssignments(code, assignments, pick, v === 0 ? watchedNames : undefined)
    // A reference to a watched name is masked to the end of its word, and a whole-word one with the next word
    // (`$OPT bob:hunter2`, `-H "${H}: x"`).
    if (watched.length) {
      const quoteAt = quoteTracker(code)
      const closeOf = enclosingClose(code)
      for (const at of watched) {
        const quote = quoteAt(at)
        let end = shellWordEnd(code, at, quote, closeOf)
        if (quote && code[end] === quote.slice(-1)) end += 1
        // A word of references and quotes only (`$OPT`, `"$OPT"`, `$A$B`) may be an option that takes the next word.
        if (/(?:^|\s)\$?["']*$/.test(code.slice(Math.max(0, at - 4), at)) && /^(?:["']|\$\{[A-Za-z_]\w*\}|\$[A-Za-z_]\w*)*$/.test(code.slice(VAR_REF_END(code, at), end))) {
          BLANK_RUN_RE.lastIndex = end
          if (BLANK_RUN_RE.exec(code)) end = shellWordEnd(code, BLANK_RUN_RE.lastIndex, '', closeOf)
        }
        // A reference inside the previous mask extends it (`$OPT $OPT2 bob:hunter2`).
        const previous = masks.at(-1)
        if (previous && at < previous[1] && previous[0] <= at) previous[1] = Math.max(previous[1], end)
        else masks.push([at, end])
      }
    }
    // Past the expansion cap, a value is taken as a secret.
    for (const n of overflow) secretAssignments.add(n)
    if (!spans.length) continue
    const view = redactRules(redactComposedWords(expanded))
    const shown = secretTokenCounts(view)
    const found = new Set<string>()
    for (const [token, count] of secretTokenCounts(expanded)) if (count > (shown.get(token) ?? 0)) found.add(token)
    // A masked unit that a substitution built (`P=hunt; …${P}er2`) masks its value's assignment, and its literal pieces.
    let k = 0
    for (const m of expanded.matchAll(SECRET_UNIT_RE)) {
      if (!found.has(m[0])) continue
      const end = m.index + m[0].length
      while (k < spans.length && spans[k]![1] <= m.index) k += 1
      // A piece after an unbraced reference reads as one unit with its name (`$P!!!`).
      let cut = m.index
      let name = ''
      for (let j = k; j < spans.length && spans[j]![0] < end; j += 1) {
        const piece = expanded.slice(cut, Math.max(spans[j]![0], m.index))
        if (piece) secrets.add(piece).add(name + piece)
        secretAssignments.add(spans[j]![2])
        secretValues.add(spans[j]![3])
        name = assignments[spans[j]![2]]!.name
        cut = Math.min(spans[j]![1], end)
      }
      if (cut > m.index && cut < end) secrets.add(expanded.slice(cut, end)).add(name + expanded.slice(cut, end))
    }
    for (const token of found) secrets.add(token)
    // A value of delimiters only (`P='@@@'`) has no unit to count: it is a secret when the view shows it fewer times,
    // counted as substituted, escapes included (`"$P"` with `P='$$$'` is `\$\$\$`). This fails closed on a delimiter a
    // masked credential also held (`SEP='='` beside `--token=x`).
    // ponytail: past 32 such values, each is taken as a secret rather than counted.
    const delimiterValues = new Map<string, boolean>()
    for (const [start, end, n, value] of spans) {
      const word = expanded.slice(start, end)
      if (!value || HAS_SECRET_UNIT_RE.test(value)) continue
      let secret = delimiterValues.get(word)
      if (secret === undefined) delimiterValues.set(word, (secret = delimiterValues.size >= 32 || expanded.split(word).length > view.split(word).length))
      if (secret) {
        secretAssignments.add(n)
        delimiterSecrets.add(value)
      }
    }
  }
  // A secret value is masked at every assignment of it, however spelled (`P=$'hunter\x32'`), and a delimiter-only one
  // wherever it stands as a whole word (`echo @@@`).
  for (const n of secretAssignments) {
    const { value } = assignments[n]!
    if (value !== undefined) secretValues.add(value)
  }
  for (const value of delimiterSecrets) secretValues.add(value)
  for (const [n, { value }] of assignments.entries()) if (value !== undefined && secretValues.has(value)) secretAssignments.add(n)
  secrets.delete('')
  if (!secrets.size && !secretAssignments.size && !masks.length && !delimiterSecrets.size) return redacted
  for (const [n, { start, end }] of assignments.entries()) if (secretAssignments.has(n)) masks.push([start, end])
  let base = out
  if (masks.length) {
    let masked = ''
    let last = 0
    for (const [start, end] of masks.sort((a, b) => a[0] - b[0])) {
      if (end <= last) continue
      const from = Math.max(start, last)
      masked += joined.slice(last, from) + maskShellWord(joined.slice(from, end))
      last = end
    }
    base = redactRules(redactComposedWords(masked + joined.slice(last)))
  }
  if (delimiterSecrets.size) base = base.replace(new RegExp(String.raw`(?<![^\s'"=])(?:${[...delimiterSecrets].map((value) => value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})(?![^\s'"])`, 'g'), '***')
  const masked = base.replace(SECRET_UNIT_RE, (unit) => (secrets.has(unit) ? '***' : unit.replace(SECRET_WORD_RE, (word) => (secrets.has(word) ? '***' : word))))
  return masked === out ? redacted : masked
}

/** Protect complete key material before credential/URL passes can remove its header. */
function redactPrivateKeys(text: string): string {
  let out = maskSpans(text, privateKeySpans(text), () => PRIVATE_KEY_MASK).replace(PRIVKEY_RE, PRIVATE_KEY_MASK)
  out = out.replace(AGE_KEY_RE, PRIVATE_KEY_MASK)
  out = out.replace(B64_PEM_RE, (blob) => /^-----BEGIN[A-Z ]*PRIVATE KEY-----/.test(Buffer.from(blob, 'base64').toString('ascii', 0, 80)) ? PRIVATE_KEY_MASK : blob)
  return out.replace(PPK_PRIVATE_RE, (_, head: string, eol: string) => `${head}${PRIVATE_KEY_MASK}${eol}`)
}

function redactRules(text: string): string {
  if (!text) return text
  const hasAssignment = text.includes('=')
  let out = redactDiscordTokens(redactWebhookUrls(redactPrivateKeys(text)))
  out = maskSplitTokens(out).replace(CRED_RE, (_, t: string) => mask(t))
  if (hasAssignment) {
    out = redactConnectionStrings(out).replace(SAS_RE, (_, head: string, value: string) => {
      const signature = /(?:^|&)sig=[^&]*/i.exec(value)
      return head + '***' + (signature ? value.slice(signature.index + signature[0].length) : '')
    })
  }
  out = out.replace(EMBEDDED_AWS_RE, (t) => mask(t))
  out = redactHeaderCredentials(out, AUTH_HDR_RE)
  out = out.replace(JWT_RE, (t) => mask(t))
  out = out.replace(WEBAPP_LINK_CREDENTIAL_RE, (_, head: string) => `${head}***`)
  out = redactHeaderCredentials(out, BEARER_RE)
  for (const re of [COOKIE_ANSI_RE, COOKIE_SQ_RE, COOKIE_DQ_RE, COOKIE_BARE_RE]) out = out.replace(re, (whole, head: string, value: string) => (cookieHeaderValue(head, value) ? `${head}***` : whole))
  out = redactCredentialParams(out)
  if (hasAssignment) {
    if (assignmentScan.hasSubscribers) assignmentScan.publish({ purpose: 'mask', characters: out.length })
    out = out.replace(ENV_RE, (whole, key: string, quote: string, value: string) => (/[A-Za-z0-9]/.test(value) && isEnvCredential(key, value) ? `${key}=${quote}${mask(value)}${quote}` : whole))
  }
  out = redactEnvSuffixes(out)
  out = out.replace(LISTED_FLAG_RE, (whole, q: string, dash: string, key: string, gap: string, vq: string | undefined, quotedValue: string | undefined, bare: string | undefined) => {
    // An unquoted value (a number, `True`, a nested list) is masked whole.
    if (bare !== undefined) return bare !== '***' && (ARGV_USER_FLAG_RE.test(dash + key) || isCredentialKey(key)) ? `${q}${dash}${key}${q}${gap}***` : whole
    const value = quotedValue ?? ''
    if (!value || value === '***') return whole
    if (ARGV_USER_FLAG_RE.test(dash + key)) return value.includes(':') ? `${q}${dash}${key}${q}${gap}${vq}${value.replace(/:.*/s, ':***')}${vq}` : whole
    return isCredentialKey(key) ? `${q}${dash}${key}${q}${gap}${vq}***${vq}` : whole
  })
  out = out.replace(PERCENT_KEY_RE, (whole, head: string, value: string) => (value && value !== '***' && isCredentialKey(percentDecode(head.slice(0, -1))) ? `${head}***` : whole))
  out = out.replace(BARE_USERINFO_RE, (_, head: string, secret: string) => head + mask(secret))
  out = out.replace(URL_USERINFO_RE, (_, head: string, secret: string) => head + (/['"\\]/.test(secret) ? '***' : mask(secret)))
  out = out.replace(URL_BARE_TOKEN_RE, (_, head: string, token: string) => head + (token.length < 8 && token.endsWith('***') ? token : mask(token)))
  out = out.replace(TELEGRAM_TOKEN_RE, (whole, boundary: string, csi: string | undefined, bot: string | undefined, id: string) => (!csi && encodesIdentifierChar(boundary) ? whole : `${boundary}${bot ?? ''}${id}:***`))
  if (!keepPhoneNumbers) out = out.replace(PHONE_RE, (phone) => { const keep = phone.length <= 8 ? 2 : 4; return `${phone.slice(0, keep)}****${phone.slice(-keep)}` })
  out = redactUserFlags(out)
  out = redactCommandFlags(out)
  out = out.replace(QUERY_KEY_RE, (whole, head: string, value: string) => (/[A-Za-z0-9]/.test(value) ? head + mask(value) : whole))
  return hasAssignment ? restoreCodeEnvKeyLiterals(text, out) : out
}

const CASE_MARKERS = [
  ...VENDOR_TOKEN_RULES.map(([marker]) => marker), 'mfa.',
  'sk-', 'ctx7sk-', 'ghp_', 'github_pat_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'AKIA', 'ASIA', 'xoxb-', 'xoxa-', 'xoxp-', 'xoxr-', 'xoxs-', 'AIza', 'pplx-', 'fal_', 'fc-',
  'bb_live_', 'gAAAA', 'sk_live_', 'sk_test_', 'rk_live_', 'SG.', 'hf_', 'r8_', 'npm_', 'pypi-', 'dop_v1_', 'doo_v1_', 'am_', 'sk_', 'tvly-', 'exa_',
  'gsk_', 'syt_', 'retaindb_', 'hsk-', 'mem0_', 'brv_', 'xapp-', 'xai-', 'ntn_', 'fw-', 'fw_', 'fpk_', 'glpat-', 'gloas-', 'gldt-', 'glrt-', 'glrtr-',
  'glcbt-', 'glptt-', 'glft-', 'glimt-', 'glagent-', 'glsoat-', 'glffct-', 'glwt-', 'GR1348941', 'pk-lf-', 'eyJ', '-----BEGIN', 'LS0tLS1CRUdJTi', 'Private-Lines:', 'AGE-SECRET-KEY-1', 'hermes-session=', '/webapp/launch#',
]
/** The literal prefixes of `CRED_RE` (`xapp-` stands for `xapp-1-`) and `JWT_RE`, the JWT's also as `JWT_ONLY`'s. */
const TOKEN_MARKERS = new Set([...CASE_MARKERS.filter((m) => ((TOKEN_PREFIX_RUN_RE.lastIndex = 0), TOKEN_PREFIX_RUN_RE.test(`${m}0-`))), `${JWT_ONLY}eyJ`])
/** What a cross-payload scan assembles: `TOKEN_MARKERS` and a private key's opener, and their proper prefixes. */
const PAYLOAD_MARKERS = new Set([...TOKEN_MARKERS, PEM_OPENER])
const PAYLOAD_MARKER_STEMS = new Set([...PAYLOAD_MARKERS].flatMap((m) => Array.from({ length: m.length - 1 }, (_, n) => m.slice(0, n + 1))))
const LOWER_MARKERS = [
  'pgpassword', 'mysql_pwd', 'sshpass', 'pwd=', 'basic=', 'proxy', 'authorization: bearer ', 'authorization: bot ', 'private key', 'postgres://', 'postgresql://', 'mysql://', 'mongodb://', 'redis://', 'amqp://', '://',
  'access_token', 'refresh_token', 'id_token', 'api_key', 'apikey', 'client_secret', 'auth_token', 'raw_secret', 'secret_input', 'key_material',
  'x-amz-signature', 'token=', 'secret=', 'password=', 'passwd', 'password', 'secret', 'token', 'api-key', 'apikey', 'clientsecret', 'private_key', 'credential', ' -u ', '--user ', 'authorization', 'signature', 'bearer ', 'cookie:', 'authorization=', 'key=', '"token"', '"secret"', '"password"', '"bearer"',
]
const DISCORD_RE = /<@!?\d{17,20}>/
const TELEGRAM_TEST_RE = new RegExp(TELEGRAM_TOKEN_RE.source, 'u')
const PHONE_TEST_RE = new RegExp(PHONE_RE.source)

/**
 * TAL-1969: values saved through `request_secret`, masked wherever they appear verbatim. A value shorter than
 * `KNOWN_SECRET_MIN_LENGTH` is not tracked: masking every occurrence of a short string would garble ordinary text.
 */
const knownSecrets = new Set<string>()
export const KNOWN_SECRET_MIN_LENGTH = 8

/** Mask `value` in every later redaction. */
export function addKnownSecret(value: string): void {
  if (value.length < KNOWN_SECRET_MIN_LENGTH || knownSecrets.has(value)) return
  knownSecrets.add(value)
  cache.clear()
  cacheBytes = 0
}

function maskKnownSecrets(text: string): string {
  let out = text
  for (const value of knownSecrets) if (out.includes(value)) out = out.split(value).join('***')
  return out
}

export function mightContainSensitiveText(text: string): boolean {
  if ([...knownSecrets].some((value) => text.includes(value))) return true
  if (mightContainBuiltinSensitiveText(text)) return true
  for (const { prefix } of pluginPatterns.values()) {
    if (SPLIT_VIEWS.some((gaps) => text.replace(gaps, '').includes(prefix))) return true
  }
  return false
}

function mightContainBuiltinSensitiveText(text: string): boolean {
  if (!text) return false
  // A control or zero-width character or an ANSI escape sequence inside a prefix (`x\u200bai-…`) does not hide it: the
  // redactor joins split tokens.
  const views = SPLIT_VIEWS.map((gaps) => text.replace(gaps, ''))
  if (CASE_MARKERS.some((m) => views.some((view) => view.includes(m)))) return true
  if (views.some((view) => DISCORD_ID_MARKER_RE.test(view))) return true
  if (crossPayloadPrefixStarts(text).length) return true
  // So is a key or token an escape sequence splits (`pass\x1b[1mword`, `123456789\x1b[0m:…`).
  return mightContainKeyword(text) || (views[0] !== text && mightContainKeyword(views[0]!))
}

function mightContainKeyword(text: string): boolean {
  const lower = text.toLowerCase()
  if (LOWER_MARKERS.some((m) => lower.includes(m))) return true
  if (CRED_KEY_NAME_RE.test(text)) return true
  // A key or URL the shell assembles from pieces (`--pass'word'`, `https\:\/\/`) is recognizable only once dequoted.
  if (/["'\\]/.test(text)) {
    const plain = dequote(text)
    if (CRED_KEY_NAME_RE.test(plain) || plain.includes('://')) return true
  }
  if (/%[0-9A-Fa-f]{2}/.test(text) && CRED_KEY_NAME_RE.test(percentDecode(text))) return true
  if (text.includes('@') && new RegExp(BARE_USERINFO_RE.source).test(text)) return true
  if (DYNAMIC_KEY_PIECE_RE.test(text) || /\$[({A-Za-z_0-9@*#?$!'-]|`/.test(text)) return true
  if (USER_FLAG_TEST_RE.test(text)) return true
  if (COMMAND_FLAG_TEST_RE.test(text)) return true
  if (text.includes(':') && TELEGRAM_TEST_RE.test(text)) return true
  if (text.includes('<@') && DISCORD_RE.test(text)) return true
  if (text.includes('+') && PHONE_TEST_RE.test(text)) return true
  if (text.includes('=') && (ENV_SUFFIX_TEST_RE.test(text) || BASIC_PAIR_NAME_RE.test(text) || CONNSTR_KEY_TEST_RE.test(text))) return true
  return false
}

/** TAL-2651: set only while `redactText` scrubs an assistant reply whose profile keeps phone numbers in chat. */
let keepPhoneNumbers = false

const cache = new Map<string, string>()
const CACHE_MAX = 4096
const CACHE_MAX_TEXT_LEN = 16384
const CACHE_MAX_BYTES = 16 * 1024 * 1024
let cacheBytes = 0

/** `keepPhones` (TAL-2651): E.164 numbers stay readable; every other rule still applies. Only assistant reply text passes it. */
export function redactText(text: unknown, enabled: boolean, keepPhones = false): unknown {
  if (typeof text !== 'string' || !text) return text
  if (!enabled) return text
  // UTF-16 preserves lone-surrogate identity; inline keys must own their backing storage. The mode is part of the key.
  const key = (keepPhones ? 'phones:' : '') + (text.length > CACHE_MAX_TEXT_LEN ? `sha256:${createHash('sha256').update(text, 'utf16le').digest('hex')}` : `text:${Buffer.from(text, 'utf16le').toString('utf16le')}`)
  const hit = cache.get(key)
  if (hit !== undefined) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  // A plugin-only match needs no shell/assignment scan of an otherwise ordinary (possibly very large) payload.
  const known = maskKnownSecrets(text)
  keepPhoneNumbers = keepPhones
  let out: string
  try { out = mightContainBuiltinSensitiveText(known) ? redactSensitive(known) : redactPluginPatterns(known) } finally { keepPhoneNumbers = false }
  // Count both strings conservatively as UTF-16, even when V8 stores them as Latin-1.
  const bytes = 2 * (key.length + out.length)
  if (bytes > CACHE_MAX_BYTES) return out
  while (cache.size >= CACHE_MAX || cacheBytes + bytes > CACHE_MAX_BYTES) {
    const oldest = cache.entries().next()
    if (oldest.done) break
    cacheBytes -= 2 * (oldest.value[0].length + oldest.value[1].length)
    cache.delete(oldest.value[0])
  }
  // Own the storage: a short substring can otherwise retain its entire parent string.
  cache.set(key, Buffer.from(out, 'utf16le').toString('utf16le'))
  cacheBytes += bytes
  return out
}

export function redactString(text: string, enabled = true): string {
  return redactText(text, enabled) as string
}

const isToolField = (v: Record<string, unknown>): boolean => typeof v.key === 'string' && typeof v.value === 'string' && typeof v.multiline === 'boolean'
/** A row line `key: value` or `- key:` in the server's row format (`toolFields`): its prefix, key, and inline value. */
const FIELD_LINE_RE = /^(\s*(?:- )?)([^:\n]+):(?: (.*))?$/

/**
 * TAL-2318: a row value with each credential-named `key:` line masked, and the indented block under it dropped. A nested
 * value (`password:` then `  - hunter2`) spans lines the text scan reads one at a time, so it never sees the key beside it.
 */
function maskFieldLines(text: string): string {
  const out: string[] = []
  let blockColumn = -1
  for (const line of text.split('\n')) {
    if (blockColumn >= 0 && (!line.trim() || line.length - line.trimStart().length > blockColumn)) continue
    blockColumn = -1
    const match = FIELD_LINE_RE.exec(line)
    if (match && isCredentialKey(match[2]!.trim())) {
      out.push(`${match[1]}${match[2]}: ***`)
      blockColumn = match[1]!.length
    } else out.push(line)
  }
  return out.join('\n')
}

export function redactValue(v: unknown, enabled: boolean): unknown {
  if (typeof v === 'string') return redactText(v, enabled)
  if (Array.isArray(v)) return v.map((item) => redactValue(item, enabled))
  if (!v || typeof v !== 'object') return v
  const out = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, redactValue(val, enabled)]))
  // TAL-2318: a result row's value sits apart from its key, and a nested one apart from its own keys, so the text scan
  // cannot see a credential key in front of either.
  if (enabled && isToolField(out) && out.value) {
    const value = isCredentialKey(out.key as string) ? '***' : maskFieldLines(out.value as string)
    Object.assign(out, { value, multiline: value.includes('\n') })
  }
  // TAL-604: a diff's `hunks` are re-parsed from its redacted text, which masks spans (a private key) that no single line shows.
  if (enabled && Array.isArray(out.hunks) && typeof out.diff === 'string') out.hunks = diffHunks(out.diff)
  // TAL-2323: a file excerpt's lines likewise, and a search's matching lines in one file, each block redacted whole as
  // numbered text so a span (a private key) over several lines is masked, every line keeping its number.
  const raw = v as Record<string, unknown>
  const numbered = (lines: { n: number; text: string }[]) => gutterLines(redactText(gutterText(lines), enabled) as string)
  const lines = enabled && typeof out.start_line === 'number' ? FileExcerptLineSchema.array().safeParse(raw.lines).data : undefined
  if (lines) out.lines = numbered(lines)
  const matches = enabled && typeof out.path === 'string' ? SearchMatchSchema.array().safeParse(raw.matches).data : undefined
  if (matches) out.matches = numbered(matches.map((match) => ({ n: match.line, text: match.text }))).map((line) => ({ line: line.n, text: line.text }))
  return out
}

export const PUBLIC_MESSAGE_INTERNAL_FIELDS = new Set(['_background_review_terminal', 'api_content', '_absorbed_message_uids', '_row_id', '_state_db_row_id', '_state_db_message_uid', '_state_db_generation', '_state_db_authored_change', '_state_db_source_key', '_db_row_id', 'state_db_row_id', '_active_turn_token', '_active_turn_user', '_fork_child_turn'])

export type Json = unknown

export function copyJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v: unknown) => copyJson(v)) as T
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, copyJson(v)])) as T
  return value
}

function scrubAliasRecord(record: unknown): unknown {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return copyJson(record)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(record as Record<string, unknown>)) if (!PUBLIC_MESSAGE_INTERNAL_FIELDS.has(k)) out[k] = copyJson(v)
  return out
}

function scrubToolCallRecord(call: unknown): unknown {
  const result = scrubAliasRecord(call)
  if (!call || typeof call !== 'object' || Array.isArray(call)) return result
  const fn = (call as Record<string, unknown>).function
  if (fn && typeof fn === 'object' && !Array.isArray(fn)) (result as Record<string, unknown>).function = scrubAliasRecord(fn)
  return result
}

function scrubMessageRecord(message: unknown, preserveApiContent: boolean): unknown {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return copyJson(message)
  const m = message as Record<string, unknown>
  const result = scrubAliasRecord(m) as Record<string, unknown>
  if (preserveApiContent && typeof m.api_content === 'string' && m.api_content) result.api_content = m.api_content
  if (Array.isArray(m.content)) result.content = m.content.map((part) => scrubAliasRecord(part))
  if (Array.isArray(m.tool_calls)) result.tool_calls = m.tool_calls.map((call) => scrubToolCallRecord(call))
  return result
}

function scrubMessageRecords(messages: unknown, preserveApiContent = false): unknown {
  if (!Array.isArray(messages)) return copyJson(messages)
  return messages.map((m) => scrubMessageRecord(m, preserveApiContent))
}

function scrubToolCallRecords(toolCalls: unknown): unknown {
  if (!Array.isArray(toolCalls)) return copyJson(toolCalls)
  return toolCalls.map((c) => scrubToolCallRecord(c))
}

function scrubRuntimeJournalSnapshot(snapshot: unknown): unknown {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return copyJson(snapshot)
  const s = snapshot as Record<string, unknown>
  const result = copyJson(s)
  if (Array.isArray(s.messages)) result.messages = scrubMessageRecords(s.messages)
  if (Array.isArray(s.tool_calls)) result.tool_calls = scrubToolCallRecords(s.tool_calls)
  return result
}

/** Copy runtime data and strip private replay aliases at their schema positions (Python `scrub_internal_replay_fields`). */
export function scrubInternalReplayFields(value: unknown, opts: { preserveMessageApiContent?: boolean; messageRecords?: boolean } = {}): unknown {
  if (Array.isArray(value)) {
    if (opts.messageRecords === false) return scrubToolCallRecords(value)
    return scrubMessageRecords(value, opts.preserveMessageApiContent ?? false)
  }
  if (!value || typeof value !== 'object') return copyJson(value)
  const v = value as Record<string, unknown>
  const result = copyJson(v)
  for (const [key, child] of Object.entries(v)) {
    if ((key === 'messages' || key === 'context_messages') && Array.isArray(child)) result[key] = scrubMessageRecords(child, opts.preserveMessageApiContent ?? false)
    else if (key === 'tool_calls' && Array.isArray(child)) result[key] = scrubToolCallRecords(child)
    else if (key === 'runtime_journal_snapshot' && child && typeof child === 'object') result[key] = scrubRuntimeJournalSnapshot(child)
  }
  return result
}

export function stripPublicInternalFields(value: unknown, opts: { messageRecords?: boolean } = {}): unknown {
  return scrubInternalReplayFields(value, { messageRecords: opts.messageRecords ?? false })
}

/** Python `format(value, '.17g')`. */
export function formatG17(n: number): string {
  let s = n.toPrecision(17)
  if (s.includes('e')) {
    const [mantissaRaw = '', expRaw = ''] = s.split('e')
    const mantissa = mantissaRaw.includes('.') ? mantissaRaw.replace(/0+$/, '').replace(/\.$/, '') : mantissaRaw
    const sign = expRaw.startsWith('-') ? '-' : '+'
    const digits = expRaw.replace(/^[+-]/, '').replace(/^0+/, '') || '0'
    return `${mantissa}e${sign}${digits.padStart(2, '0')}`
  }
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '')
  return s
}

/** Python `process_event_utils.build_active_turn_token`. */
export function buildActiveTurnToken(streamId: unknown, pendingStartedAt: unknown): string | null {
  if (!streamId) return null
  const started = typeof pendingStartedAt === 'number' ? pendingStartedAt : typeof pendingStartedAt === 'string' ? Number(pendingStartedAt) : Number.NaN
  if (!Number.isFinite(started) || started <= 0) return null
  return `${str(streamId).trim()}:${formatG17(started)}`
}

/** TAL-452: a user message longer than either limit ships `_collapsible`, so clients fold it behind "Show more". */
const COLLAPSIBLE_USER_MESSAGE_LINES = 20
const COLLAPSIBLE_USER_MESSAGE_CHARS = 2000

/**
 * Whether a public (redacted) row is a typed user message (no steer, wakeup, marker or delivery) longer than either limit, measured
 * without the `[Attached files: ...]` line clients hide. TAL-2638: a scheduled task's prompt counts too, so a client that shows it
 * as a message keeps it bounded.
 */
function isCollapsibleUserMessage(item: Record<string, unknown>): boolean {
  const marker = item._marker_kind !== undefined && item._marker_kind !== 'scheduled_task'
  if (item.role !== 'user' || item._steer !== undefined || item._background_update !== undefined || marker || item._delivery !== undefined) return false
  const text = stripAttachedFilesMarker(messageText(item.content))
  return text.length > COLLAPSIBLE_USER_MESSAGE_CHARS || text.split('\n').length > COLLAPSIBLE_USER_MESSAGE_LINES
}

/**
 * TAL-600: how clients show a public row. A tool result or consumed steer shows only inside its turn's activity scene
 * (`in_scene`); a silent background reply, or a row with nothing to show, not at all (`hidden`); every other row on its own.
 */
function messageDisplay(item: Record<string, unknown>): 'row' | 'hidden' | 'in_scene' {
  const byKind = kindDisplay(item)
  if (byKind) return byKind
  if (item._marker_kind) return 'row'
  const shown = Boolean(messageText(item.content).trim()) || (Array.isArray(item.attachments) && item.attachments.length > 0) || (item.role === 'user' && hasNativeImages([item]))
  if (item.role !== 'assistant') return shown ? 'row' : 'hidden'
  const hasTools = Array.isArray(item.tool_calls) && item.tool_calls.length > 0
  return shown || hasTools || Boolean(item.reasoning || item._anchor_activity_scene) ? 'row' : 'hidden'
}

/**
 * One user `content[*]` part (Python `_redact_message_content_part`): an `image_url.url` raster data URI passes through
 * unscanned (TAL-583). The exemption exists only at this schema position; image-shaped values elsewhere are redacted.
 */
function redactUserContentPart(part: unknown, enabled: boolean): unknown {
  if (!enabled || !part || typeof part !== 'object' || Array.isArray(part)) return redactValue(part, enabled)
  const p = part as Record<string, unknown>
  const image = p.image_url
  if (p.type !== 'image_url' || !image || typeof image !== 'object' || Array.isArray(image)) return redactValue(part, enabled)
  const url = (image as Record<string, unknown>).url
  if (!isRasterDataUri(url)) return redactValue(part, enabled)
  const rest = Object.fromEntries(Object.entries(image).filter(([k]) => k !== 'url'))
  const redacted = redactValue({ ...p, image_url: rest }, enabled) as Record<string, unknown>
  redacted.image_url = { ...(redacted.image_url as Record<string, unknown>), url }
  return redacted
}

/**
 * TAL-1945: a display copy of a `hold_stream` turn's row, without the text the user never received. A hidden assistant row
 * keeps only its tool calls; a published row with `commentary_withheld` loses its commentary, which the Agent also flattens
 * into `reasoning`. Stored rows and model replay keep theirs.
 */
function withoutWithheldText(message: unknown): unknown {
  if (!isDict(message) || message.role !== 'assistant') return message
  const hidden = message.display_kind === 'hidden'
  if (!hidden && !(isDict(message.display_metadata) && message.display_metadata.commentary_withheld)) return message
  const { codex_message_items: _withheld, ...display } = normalizeAssistantDisplay(message)
  if (!hidden) return { ...display, reasoning: withoutReasoningParts(str(display.reasoning), codexCommentary(message)) }
  return { ...Object.fromEntries(Object.entries(display).filter(([key]) => !REASONING_FIELDS.has(key))), content: Array.isArray(message.content) ? message.content.filter(isToolUse) : '' }
}

/**
 * TAL-2651: an assistant reply's own text (a string, or its `text` parts) with phone numbers kept for a profile that opts
 * in; every other part, a tool call's input included, is redacted as usual.
 */
function redactReplyContent(content: unknown, enabled: boolean): unknown {
  if (typeof content === 'string') return redactText(content, enabled, true)
  if (!Array.isArray(content)) return redactValue(content, enabled)
  return content.map((part) => {
    const redacted = redactValue(part, enabled)
    return isDict(part) && part.type === 'text' && typeof part.text === 'string' ? { ...(redacted as Record<string, unknown>), text: redactText(part.text, enabled, true) } : redacted
  })
}

function publicMessageProjection(message: unknown, enabled: boolean, activeTurnToken: string | null, workspace: string | null, sessionId: string | null, keepChatPhones = false): unknown {
  const isActive = Boolean(message && typeof message === 'object' && (message as Record<string, unknown>).role === 'user' && activeTurnToken !== null && (message as Record<string, unknown>)._active_turn_token === activeTurnToken)
  // Exports and nested public documents bypass scene hydration; project their user content at this boundary too.
  const scrubbed = withoutWithheldText(normalizeUserDisplay((scrubInternalReplayFields([message], { messageRecords: true }) as unknown[])[0]))
  if (!scrubbed || typeof scrubbed !== 'object' || Array.isArray(scrubbed)) return redactValue(scrubbed, enabled)
  const item: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(scrubbed as Record<string, unknown>)) {
    if (PUBLIC_MESSAGE_INTERNAL_FIELDS.has(key)) continue
    // TAL-909: a tool row's metadata carries the whole edit diff, which ships capped and redacted as its call's `edit_diff`.
    if (key === 'display_metadata' && (scrubbed as Record<string, unknown>).role === 'tool') continue
    const userParts = key === 'content' && Array.isArray(value) && (scrubbed as Record<string, unknown>).role === 'user'
    // TAL-2325: a tool row ships without the image data its model was handed.
    const shipped = key === 'content' && (scrubbed as Record<string, unknown>).role === 'tool' ? withoutImageData(value) : value
    // Preserve the string/parts/null contract and redact JSON credential fields with their key context intact.
    const publicValue = key === 'content' && shipped != null && typeof shipped !== 'string' && !Array.isArray(shipped) ? JSON.stringify(shipped) : shipped
    const reply = keepChatPhones && (key === 'content' || key === '_spoken_reply') && (scrubbed as Record<string, unknown>).role === 'assistant'
    item[key] = userParts ? value.map((part) => redactUserContentPart(part, enabled)) : reply ? redactReplyContent(publicValue, enabled) : redactValue(publicValue, enabled)
  }
  if (isActive) item._active_turn_user = true
  // Server-owned: a `_collapsible` the stored row carries never survives the projection's own decision.
  if (isCollapsibleUserMessage(item)) item._collapsible = true
  else delete item._collapsible
  item._display = messageDisplay(item)
  // TAL-598: stored and Agent rows may carry these as numeric strings or mixed arrays; ship the contract types or nothing.
  for (const key of ['_ts', '_turnDuration', '_turnTps'] as const) {
    if (!(key in item)) continue
    const n = typeof item[key] === 'string' && item[key] !== '' ? Number(item[key]) : item[key]
    if (typeof n === 'number' && Number.isFinite(n)) item[key] = n
    else Reflect.deleteProperty(item, key)
  }
  if ('_turnUsage' in item && !TurnUsageSchema.safeParse(item._turnUsage).success) delete item._turnUsage
  if ('reasoning_titles' in item) {
    const titles = Array.isArray(item.reasoning_titles) ? item.reasoning_titles.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())) : []
    if (titles.length) item.reasoning_titles = titles
    else delete item.reasoning_titles
  }
  return withMessageToolDisplay(scrubbed as Record<string, unknown>, item, enabled, workspace, sessionId)
}

/**
 * A redacted call with its server `kind` and `target`, taken from the raw call's parsed args redacted once (never a
 * redacted JSON string, which masks a different span), so a call shows one target live, after replay and after reload.
 */
function withToolDisplay<T>(raw: unknown, redacted: T, enabled: boolean, workspace: string | null, sessionId: string | null): T {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !redacted || typeof redacted !== 'object' || Array.isArray(redacted)) return redacted
  const record = typedMaskedCall(raw as Record<string, unknown>, enabled)
  const out = { ...redacted } as Record<string, unknown>
  if (record.result_view !== (raw as Record<string, unknown>).result_view) out.result_view = redactValue(record.result_view, enabled)
  if (record.args !== undefined) out.args = redactArgs(record.args, enabled)
  if (record.input !== undefined) out.input = redactArgs(record.input, enabled)
  // Structured results are redacted by key too (`{ result: { token } }`); text results keep the text redaction.
  for (const key of ['result', 'output'] as const) if (record[key] && typeof record[key] === 'object') out[key] = redactArgs(record[key], enabled)
  const fnArgs = record.function && typeof record.function === 'object' ? (record.function as Record<string, unknown>).arguments : undefined
  if (enabled && fnArgs !== undefined && out.function && typeof out.function === 'object') {
    // A JSON-string `arguments` is redacted as parsed args; an object-valued one (`ToolCallSchema` accepts any JSON) directly.
    if (typeof fnArgs !== 'string') out.function = { ...out.function, arguments: redactArgs(fnArgs, enabled) }
    else try { out.function = { ...out.function, arguments: JSON.stringify(redactArgs(JSON.parse(fnArgs), enabled)) } } catch { out.function = { ...(out.function as Record<string, unknown>), arguments: redactValue(fnArgs, enabled) } /* unparseable: redacted as text */ }
  }
  // TAL-2318: the argument rows, from the arguments redacted by key like `args` (a bridged call's own), each value capped.
  const args = redactArgs(toolArgs(record), enabled)
  // TAL-2328: a call whose result shows the code it ran (a pathless excerpt) leaves its `code` out of its argument rows.
  if (isDict(args)) out.args_fields = cappedFields(toolFields(args), TOOL_ARG_CONTENT_CAP).filter((field) => !(field.key === 'code' && showsItsCode(out.result_view)))
  // TAL-1458: only a call naming a file carries `focus_path`, so a bare completion never clears its start frame's.
  const { focus_path: focusPath, ...display } = redactedToolDisplay(record, enabled, workspace)
  // TAL-2323: the files a read or search result names, located in the workspace from their redacted paths; TAL-2325: its local media served for this session.
  if (isDict(out.result_view)) out.result_view = withResultFocusPaths(out.result_view, workspace, sessionId)
  return withDisplaySettings({ ...out, ...display, ...(focusPath ? { focus_path: focusPath } : {}) }, toolName(record), record.is_error === true) as T
}

/**
 * TAL-2331, TAL-2341: a call as the Tool calls switches decide it now, replacing any stamp it carries (a journaled frame).
 * `hidden` marks a lookup the transcript leaves out (a failed one stays, so its completion clears the start frame's flag);
 * `opens_raw`, `media_in_details` and `activity_unnamed` mark a switch that is off; `tool_row_outcomes` off drops the
 * collapsed row's outcome and `live_tool_progress` off the timer's start and the background process.
 */
export function withDisplaySettings(call: Record<string, unknown>, name: unknown, isError: boolean): Record<string, unknown> {
  const { hidden: _hidden, opens_raw: _raw, media_in_details: _media, activity_unnamed: _unnamed, ...rest } = call
  if (!displaySetting('live_tool_progress')) { delete rest.started_at; delete rest.process_id }
  if (!displaySetting('tool_row_outcomes') && isDict(rest.result_view) && 'outcome' in rest.result_view) {
    const { outcome: _outcome, ...view } = rest.result_view
    rest.result_view = view
  }
  return {
    ...rest, ...(hiddenLookup(name, isError) ? { hidden: true } : {}), ...(displaySetting('formatted_tool_results') ? {} : { opens_raw: true }),
    ...(displaySetting('inline_tool_media') ? {} : { media_in_details: true }), ...(displaySetting('live_activity_current_tool') ? {} : { activity_unnamed: true }),
  }
}

/** TAL-2328: a result view showing the code its call ran: an excerpt without a path (`code` presentation). */
const showsItsCode = (view: unknown): boolean => isDict(view) && isDict(view.file_excerpt) && view.file_excerpt.path === ''

/** Code the sidecar cut at its cap: the live snapshot's `...` marker, or the bounded `raw_args` text. */
function isCutCode(code: string): boolean {
  if (code.length < TOOL_ARG_CONTENT_CAP) return false
  const length = Array.from(code).length
  return length === TOOL_ARG_CONTENT_CAP || (length === TOOL_ARG_CONTENT_CAP + 3 && code.endsWith('...'))
}

/**
 * TAL-2299: a call's arguments with the values its `browser_exec` code types into a page masked (`maskTypedBrowserText`),
 * in a bridge's entries too. JSON text is masked as its parsed arguments; text that does not parse and types is withheld.
 * The same object when nothing is typed.
 */
function typedMaskedArgs(name: string, args: unknown): unknown {
  if (typeof args === 'string') {
    if (name !== 'browser_exec' && name !== 'tool_call') return args
    const parsed = jsonOrNull(args)
    if (parsed === null) return typesIntoPage(args) ? '***' : args
    const masked = typedMaskedArgs(name, parsed)
    return masked === parsed ? args : JSON.stringify(masked)
  }
  if (!isDict(args)) return args
  if (name === 'tool_call' && Array.isArray(args.calls)) {
    const entries = args.calls as unknown[]
    const calls = entries.map((entry) => {
      if (!isDict(entry)) return entry
      const masked = typedMaskedArgs(str(entry.name), entry.arguments)
      return masked === entry.arguments ? entry : { ...entry, arguments: masked }
    })
    return calls.some((entry, i) => entry !== entries[i]) ? { ...args, calls } : args
  }
  if (name !== 'browser_exec' || typeof args.code !== 'string') return args
  const code = maskTypedBrowserText(args.code, isCutCode(args.code))
  return code === args.code ? args : { ...args, code }
}

/**
 * TAL-2299: the display copy of a call, which every public field of it derives from (arguments in each shape, target,
 * argument rows, raw view, code excerpt): the call itself unless it is a `browser_exec` call or a bridge. The stored call
 * and private replay keep the code as it ran.
 */
function typedMaskedCall(call: Record<string, unknown>, enabled: boolean): Record<string, unknown> {
  const name = rawToolName(call)
  if (!enabled || (name !== 'browser_exec' && name !== 'tool_call')) return call
  const out = { ...call }
  for (const key of ['args', 'input', 'raw_args'] as const) if (call[key] !== undefined) out[key] = typedMaskedArgs(name, call[key])
  if (isDict(call.function) && call.function.arguments !== undefined) out.function = { ...call.function, arguments: typedMaskedArgs(name, call.function.arguments) }
  const view = call.result_view
  const lines = isDict(view) && showsItsCode(view) ? FileExcerptLineSchema.array().safeParse((view.file_excerpt as Record<string, unknown>).lines).data : undefined
  if (isDict(view) && lines) {
    const text = lines.map((line) => line.text).join('\n')
    const args = toolArgs(call)
    // An excerpt that is not the call's whole code was cut on the way, so its typing call may sit past the cut.
    const whole = isDict(args) && typeof args.code === 'string' && args.code.replace(/\n+$/, '') === text
    const masked = maskTypedBrowserText(text, !whole || isCutCode(text))
    if (masked !== text) out.result_view = { ...view, file_excerpt: { ...(view.file_excerpt as Record<string, unknown>), ...codeExcerpt({ code: masked }) } }
  }
  return out
}

/**
 * The target is derived in the live order: the sidecar's snapshot (first four arguments, capped) before redaction. TAL-1537:
 * `workspace` is the session's root, under which an absolute path still names a companion page's file.
 */
function redactedToolDisplay(call: Record<string, unknown>, enabled: boolean, workspace: string | null): ReturnType<typeof toolDisplay> {
  return toolDisplay(toolName(call), redactArgs(snapshotArgs(toolArgs(call)), enabled), workspace)
}

/** TAL-1458: the session's `focus_path`, the last non-null one of its persisted calls as each call ships it. */
export function sessionFocusPath(calls: unknown[], enabled: boolean, workspace: string | null): string | null {
  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i]
    const path = call && typeof call === 'object' && !Array.isArray(call) ? redactedToolDisplay(call as Record<string, unknown>, enabled, workspace).focus_path : null
    if (path) return path
  }
  return null
}

/** Every non-empty scalar of a credential value masked, keeping its shape (`{ password: ['x'] }` → `['***']`). */
function maskLeaves(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskLeaves)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, maskLeaves(item)]))
  return (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') && String(value) !== '' ? '***' : value
}

/** An argv element that is a flag (`--password`), and one that takes `user:password` (`-u`, `--user`, `--proxy-user`). */
const ARGV_FLAG_RE = /^-{1,2}([A-Za-z0-9_][A-Za-z0-9_.-]*)$/
const ARGV_USER_FLAG_RE = /^(?:-[uU]|--user|--proxy-u(?:s(?:e(?:r)?)?)?)$/

/** The fields that name a header in a `{ name: 'Authorization', value }` record. */
const HEADER_LABEL_FIELDS = new Set(['name', 'key', 'header'])

/** Tool arguments redacted like any value, plus every scalar under a credential-named key (`{ password: 'x' }`). */
function redactArgs(value: unknown, enabled: boolean): unknown {
  if (!enabled) return value
  if (Array.isArray(value)) {
    // A `[name, value]` header tuple naming a credential.
    if (value.length === 2 && typeof value[0] === 'string' && isCredentialKey(value[0])) return [value[0], maskLeaves(value[1])]
    // An argv array (`['login', '--password', 'hunter2']`): a credential flag's value is the next element.
    const commandMasks = commandFlagMasks(value.map((item) => (typeof item === 'string' || typeof item === 'number' ? String(item) : '')))
    return value.map((item, i) => {
      const from = commandMasks.get(i)
      if (from !== undefined) return typeof item === 'string' ? maskWordFrom(item, item, from) : maskLeaves(item)
      const flag: unknown = value[i - 1]
      if (typeof flag === 'string' && item !== '' && item !== null && item !== undefined) {
        if (ARGV_USER_FLAG_RE.test(flag)) return typeof item === 'string' ? item.replace(/:.*/s, ':***') : maskLeaves(item)
        const key = ARGV_FLAG_RE.exec(flag)?.[1]
        // Any value: a numeric password or a nested list is a credential too.
        if (key !== undefined && isCredentialKey(key)) return maskLeaves(item)
      }
      return redactArgs(item, enabled)
    })
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    // A `{ name: 'Authorization', value: ... }` pair (HAR and similar header lists).
    // Any label field naming a credential labels the value (`{ name: 'metadata', header: 'Authorization', value }`).
    const labelled = [...HEADER_LABEL_FIELDS].some((field) => typeof record[field] === 'string' && isCredentialKey(record[field]))
    // A labelled credential header masks every payload field (`value`, `values`, ...); its label fields stay.
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, isCredentialKey(key) || (labelled && !HEADER_LABEL_FIELDS.has(key)) ? maskLeaves(item) : redactArgs(item, enabled)]))
  }
  return redactValue(value, enabled)
}

const isToolUse = (part: unknown): boolean => Boolean(part && typeof part === 'object' && (part as Record<string, unknown>).type === 'tool_use')

/** Every tool call a redacted message carries (OpenAI `tool_calls`, `tool_use` blocks, scene rows), stamped from its raw twin. */
function withMessageToolDisplay(raw: Record<string, unknown>, item: Record<string, unknown>, enabled: boolean, workspace: string | null, sessionId: string | null): Record<string, unknown> {
  if (Array.isArray(raw.tool_calls) && Array.isArray(item.tool_calls)) {
    const calls = raw.tool_calls as unknown[]
    item.tool_calls = item.tool_calls.map((call: unknown, i) => withToolDisplay(calls[i], call, enabled, workspace, sessionId))
  }
  if (Array.isArray(raw.content) && Array.isArray(item.content)) {
    const parts = raw.content as unknown[]
    item.content = item.content.map((part: unknown, i) => (isToolUse(parts[i]) ? withToolDisplay(parts[i], part, enabled, workspace, sessionId) : part))
  }
  const rawScene = raw._anchor_activity_scene
  const scene = item._anchor_activity_scene
  if (rawScene && typeof rawScene === 'object' && scene && typeof scene === 'object' && Array.isArray((scene as Record<string, unknown>).activity_rows)) {
    item._anchor_activity_scene = { ...scene, activity_rows: withSceneToolDisplay((rawScene as Record<string, unknown>).activity_rows, (scene as Record<string, unknown>).activity_rows as unknown[], enabled, workspace, sessionId) }
  }
  return item
}

/** Redacted scene rows (the detail preview and the paged rows) stamped from their raw twins the same way. */
export function withSceneToolDisplay(rawRows: unknown, rows: unknown[], enabled: boolean, workspace: string | null, sessionId: string | null = null): unknown[] {
  const raws = Array.isArray(rawRows) ? rawRows : []
  return rows.map((row, i) => {
    const rawTool = (raws[i] as Record<string, unknown> | undefined)?.tool
    if (!row || typeof row !== 'object' || Array.isArray(row) || !rawTool) return row
    return { ...row, tool: withRawTool(rawTool as Record<string, unknown>, withToolDisplay(rawTool, (row as Record<string, unknown>).tool as Record<string, unknown>, enabled, workspace, sessionId), enabled) }
  })
}

/**
 * TAL-2338: a call's arguments or result as its row's raw view shows and copies it: without image data, redacted by key like
 * `args` (a JSON text parsed first, so a credential key inside it masks its value), as indented JSON when it is or parses to
 * an object or list, else its text redacted. Absent when empty.
 */
export function rawToolText(value: unknown, enabled: boolean): string | undefined {
  const clean = withoutImageData(value)
  if (typeof clean === 'string') {
    if (!clean.trim()) return undefined
    const parsed = /^\s*[[{]/.test(clean) ? jsonOrNull(clean) : null
    return parsed === null ? redactValue(clean, enabled) as string : rawToolText(parsed, enabled)
  }
  if (clean === null || clean === undefined) return undefined
  if (typeof clean === 'object' && !Object.keys(clean).length) return undefined
  return JSON.stringify(redactArgs(clean, enabled), null, 2)
}

const jsonOrNull = (text: string): object | null => { try { const value = JSON.parse(text) as unknown; return value !== null && typeof value === 'object' ? value : null } catch { return null } }

/**
 * TAL-2338: a scene row's or live frame's call with `raw_args` and `raw_result` (`rawToolText`). A live completion's come
 * from the sidecar's bounded `raw_args` and `raw_result`, a journaled frame's from its own (already raw) fields, a scene row's
 * from its whole arguments and result text. A frame without one keeps its start frame's.
 */
function withRawTool(call: Record<string, unknown>, out: Record<string, unknown>, enabled: boolean): Record<string, unknown> {
  const raw = typedMaskedCall(call, enabled)
  const { raw_args: _args, raw_result: _result, ...rest } = out
  const rawArgs = rawToolText(raw.raw_args ?? toolArgs(raw), enabled)
  const result = raw.raw_result ?? raw.result ?? raw.output
  const rawResult = rawToolText(result, enabled)
  // TAL-2340: the background process the call started, whose latest output line its row shows.
  const processId = displaySetting('live_tool_progress') ? startedProcessId(toolName(raw), result) : null
  return { ...rest, ...(rawArgs === undefined ? {} : { raw_args: rawArgs }), ...(rawResult === undefined ? {} : { raw_result: rawResult }), ...(processId ? { process_id: processId } : {}) }
}

function redactMessages(messages: unknown, enabled: boolean, activeTurnToken: string | null, workspace: string | null, sessionId: string | null, keepChatPhones = false): unknown {
  if (!Array.isArray(messages)) return redactValue(messages, enabled)
  return messages.map((m) => publicMessageProjection(m, enabled, activeTurnToken, workspace, sessionId, keepChatPhones))
}

function redactToolCalls(toolCalls: unknown, enabled: boolean, workspace: string | null, sessionId: string | null): unknown {
  const scrubbed = scrubInternalReplayFields(toolCalls, { messageRecords: false })
  const redacted = redactValue(scrubbed, enabled)
  return Array.isArray(scrubbed) && Array.isArray(redacted) ? redacted.map((call: unknown, i) => withToolDisplay(scrubbed[i], call, enabled, workspace, sessionId)) : redacted
}

/**
 * A live `tool` / `tool_complete` frame as it leaves the server (SSE, journal, legacy replay): redacted like session detail, then
 * stamped. TAL-1537: without the session `workspace` (a native gateway frame, a replay restamp) only a relative path is a
 * `focus_path`; a replayed frame keeps the one it was stamped with live. TAL-2325: `sessionId` joins its local media URLs.
 */
export function publicToolFrame(data: Record<string, unknown>, enabled: boolean, workspace: string | null = null, sessionId: string | null = null): Record<string, unknown> {
  const frame = withRawTool(data, withToolDisplay(data, redactValue(data, enabled) as Record<string, unknown>, enabled, workspace, sessionId), enabled)
  // A frame without a displayable argument (a bare completion, or `args: {}`) has no target or argument rows of its own:
  // omitting them keeps the ones its start frame set.
  if (!frame.target) delete frame.target
  // A completion that moved its code into its result keeps its empty rows, which replace the start frame's.
  if (Array.isArray(frame.args_fields) && !frame.args_fields.length && !showsItsCode(frame.result_view)) delete frame.args_fields
  // TAL-2380: a live computer call's row offers to open the profile's screen; settled history never does.
  if (toolName(data) === 'computer_use') frame.screen_action = true
  return frame
}

/**
 * TAL-2333: the call an approval holds as its tool row shows it, from the frame its `tool` event carried. A shell call's
 * argument rows stay out: its approval's `command` shows instead.
 */
export function approvalTool(call: Record<string, unknown>, enabled: boolean, workspace: string | null): ApprovalTool {
  const frame = publicToolFrame(call, enabled, workspace)
  const kind = frame.kind as ApprovalTool['kind']
  return {
    name: toolName(call), kind, target: str(frame.target),
    ...(frame.verb ? { verb: frame.verb as ApprovalTool['verb'] } : {}), ...(frame.app ? { app: frame.app as ApprovalTool['app'] } : {}),
    ...(kind !== 'shell' && Array.isArray(frame.args_fields) ? { args_fields: frame.args_fields as ApprovalTool['args_fields'] } : {}),
    // TAL-2341: as on the call's own frame, so a Live Activity does not name the call the approval holds either.
    ...(frame.activity_unnamed === true ? { activity_unnamed: true as const } : {}),
  }
}

/**
 * TAL-2336: `text` on one line within a Live Activity's limit, an ellipsis marking a cut. The limit counts UTF-16 code units,
 * as the contract's `max` and Relay's validator do, and a cut never splits a character.
 */
export const activityText = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim()
  if (line.length <= ACTIVITY_TOOL_MAX) return line
  let cut = ''
  for (const char of line) {
    if (cut.length + char.length > ACTIVITY_TOOL_MAX - 1) break
    cut += char
  }
  return `${cut}…`
}

/**
 * TAL-2336: a call's display fields as a Live Activity and a push alert name it, each string capped. Without `details` (the
 * `activity_call_details` setting off) it carries no text the call named: no target, app or outcome value.
 */
function activityFields(fields: { kind?: unknown; target?: unknown; verb?: unknown; app?: unknown }, done: boolean, failed: boolean, outcome: ActivityTool['outcome'], details: boolean): ActivityTool {
  const app = details && isDict(fields.app) ? str(fields.app.name) : ''
  if (outcome && !details) { const { value: _value, ...rest } = outcome; outcome = rest }
  return {
    kind: (str(fields.kind) || 'unknown') as ActivityTool['kind'], target: details ? activityText(str(fields.target)) : '', done, ...(failed ? { failed: true as const } : {}),
    ...(fields.verb ? { verb: fields.verb as ActivityTool['verb'] } : {}), ...(app ? { app: { name: activityText(app) } } : {}),
    ...(outcome ? { outcome: { ...outcome, ...(outcome.value === undefined ? {} : { value: activityText(outcome.value) }) } } : {}),
  }
}

/**
 * TAL-2336: a run's call from its live record, as its transcript row shows it: redacted, with its outcome once it finished.
 * A call the transcript leaves out (TAL-2331 `hidden`) is named nowhere else either.
 */
export function activityTool(call: Record<string, unknown>, enabled: boolean, workspace: string | null, details = true): ActivityTool | undefined {
  const frame = publicToolFrame(call, enabled, workspace)
  if (frame.hidden === true) return undefined
  // From the call itself: the transcript's `tool_row_outcomes` switch (TAL-2341) leaves the frame's out.
  const view = redactValue(call.result_view, enabled)
  const outcome = isDict(view) && isDict(view.outcome) ? view.outcome as ActivityTool['outcome'] : undefined
  return activityFields(frame, call.done === true, call.is_error === true, outcome, details)
}

/**
 * TAL-2337: a run status under the redaction policy in force now. Its `current_tool` was redacted (or not) when the status
 * was built; with redaction on, its texts are redacted again on delivery, so a status built while it was off never ships a
 * credential once it is back on. Redacting a redacted text changes nothing. TAL-2341: with `status_chip_current_action` off
 * it names no call.
 */
export function redactedRunStatus<T>(status: T, enabled: boolean): T {
  if (!isDict(status) || !isDict(status.current_tool)) return status
  if (!displaySetting('status_chip_current_action')) { const { current_tool: _tool, ...rest } = status; return rest as T }
  if (!enabled) return status
  const tool = status.current_tool as ActivityTool
  const text = (value: string): string => activityText(redactString(value, true))
  return { ...status, current_tool: { ...tool, target: text(tool.target), ...(tool.app ? { app: { name: text(tool.app.name) } } : {}), ...(tool.outcome?.value === undefined ? {} : { outcome: { ...tool.outcome, value: text(tool.outcome.value) } }) } }
}

/** TAL-2336: an approval's `tool` as TAL-2333 sets it; an Agent's own `tool` field (a name) is not one. */
export const isApprovalTool = (tool: unknown): tool is ApprovalTool => typeof tool === 'object' && tool !== null && typeof (tool as ApprovalTool).kind === 'string'

/** TAL-2336: the call an approval holds (its `tool`), still running and waiting on the user. */
export function heldActivityTool(tool: ApprovalTool, details = true): ActivityTool {
  return activityFields(tool, false, false, { key: 'pending_approval', tone: 'attention' }, details)
}

/** The open call a tool completion settles: the one with its Agent id, else the newest id-less call of the same name; -1 when none. */
export function completedToolIndex(calls: readonly Record<string, unknown>[], tid: string, name: unknown): number {
  const exact = tid ? calls.findLastIndex((call) => !call.done && call.tid === tid) : -1
  return exact >= 0 ? exact : calls.findLastIndex((call) => !call.done && !call.tid && call.name === name)
}

/** A tool frame carrying its public call `id` in place of the sidecar-internal `tid`. */
export function withToolId(data: Record<string, unknown>, id: string): Record<string, unknown> {
  const frame: Record<string, unknown> = { ...data, id }
  delete frame.tid
  return frame
}

export function redactNestedMessageContainers(value: unknown, enabled: boolean, workspace: string | null = null, sessionId: string | null = null): unknown {
  const scrubbed = scrubInternalReplayFields(value)
  if (!scrubbed || typeof scrubbed !== 'object' || Array.isArray(scrubbed)) return redactValue(scrubbed, enabled)
  const result: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(scrubbed as Record<string, unknown>)) {
    if ((key === 'messages' || key === 'context_messages') && Array.isArray(child)) result[key] = redactMessages(child, enabled, null, workspace, sessionId)
    else if (key === 'tool_calls' && Array.isArray(child)) result[key] = redactToolCalls(child, enabled, workspace, sessionId)
    else if (key === 'runtime_journal_snapshot' && child && typeof child === 'object') result[key] = redactNestedMessageContainers(child, enabled, workspace, sessionId)
    else result[key] = redactValue(child, enabled)
  }
  return result
}

/**
 * Redact credentials in a public session response without mutation (Python `redact_session_data`). `keepChatPhones`
 * (TAL-2651): the session's profile sets `security.redact_phone_numbers: false`, so its assistant replies keep phone numbers.
 */
export function redactSessionData(session: Record<string, unknown>, enabled: boolean, keepChatPhones = false): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  const activeTurnToken = buildActiveTurnToken(session.active_stream_id, session.pending_started_at)
  // TAL-1537: the session's own root decides which absolute tool paths are its `focus_path` files.
  const workspace = typeof session.workspace === 'string' && session.workspace ? session.workspace : null
  // TAL-2325: and its id serves its tool results' local media.
  const sessionId = typeof session.session_id === 'string' && session.session_id ? session.session_id : null
  for (const [key, value] of Object.entries(session)) {
    if (PUBLIC_MESSAGE_INTERNAL_FIELDS.has(key)) continue
    if (key === 'title' && typeof value === 'string') result[key] = redactText(value, enabled)
    else if (key === 'messages') result[key] = redactMessages(value, enabled, activeTurnToken, workspace, sessionId, keepChatPhones)
    else if (key === 'context_messages') result[key] = redactMessages(value, enabled, activeTurnToken, workspace, sessionId)
    else if (key === 'tool_calls' && Array.isArray(value)) result[key] = redactToolCalls(value, enabled, workspace, sessionId)
    else if (key === 'todo_state' || key === 'runtime_journal_snapshot') result[key] = redactNestedMessageContainers(value, enabled, workspace, sessionId)
    else result[key] = copyJson(value)
  }
  return result
}

export const publicSessionProjection = redactSessionData
