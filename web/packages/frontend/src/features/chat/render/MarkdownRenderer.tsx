/**
 * The single Markdown rendering adapter. Streamdown owns parsing and
 * sanitization; only the required plugins are enabled: code via Shiki,
 * Mermaid, math via KaTeX, and CJK. Hermes structures are typed components
 * elsewhere and are never passed through here as HTML.
 */
import { use, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Streamdown, defaultRehypePlugins, defaultRemarkPlugins, parseMarkdownIntoBlocks, type AnimateOptions, type LinkSafetyConfig, type StreamdownProps } from 'streamdown'
import { cjk } from '@streamdown/cjk'
import { appUrl } from '../../../lib/appRoot'
import { CodeBlock, LineEndedContext } from './CodeBlock'

/** TAL-2323: a tool card's file excerpt loads the code block body with this renderer chunk. */
export { CodeBlockBody } from './CodeBlock'
import { code, HIGHLIGHTED_LANGUAGES } from './codeHighlight'
import { JsonCodeBlock } from './JsonCodeBlock'
import { SvgCodeBlock } from './SvgCodeBlock'
import { LinkCheckContext, type LinkCheck } from './LinkCheckContext'
import { OpenFileContext } from './OpenFileContext'
import type { OpenFileRequest } from '../../workspace/openFileRequest'
import type { MarkdownProps } from './Markdown'
import { createIncrementalMarkdownParser } from './incrementalMarkdown'
import 'streamdown/styles.css'
import { LinkSafetyDialog } from './LinkSafetyDialog'
import { ARRIVE_EASE, followHeight, prefersReducedMotion } from '../../../lib/motion'

const STREAM_WORDS = { animation: 'blurIn', sep: 'word', duration: 400, easing: ARRIVE_EASE, stagger: 12, maxBacklogMs: 120 } satisfies AnimateOptions

// Streamdown checks renderers before Mermaid, so `mermaid` keeps its diagram; unlabeled fences fall back to `code`.
const OWN_RENDERERS = new Set(['json', 'mermaid', 'mmd'])
const CODE_LANGUAGES = HIGHLIGHTED_LANGUAGES.filter((language) => !OWN_RENDERERS.has(language))
const PLUGINS = { code, cjk, renderers: [{ language: 'json', component: JsonCodeBlock }, { language: 'svg', component: SvgCodeBlock }, { language: CODE_LANGUAGES, component: CodeBlock }] }
const loadMermaid = () => import('./diagramPlugin').then(({ mermaid }) => mermaid)
const loadMath = () => Promise.all([import('@streamdown/math'), import('katex/dist/katex.min.css')]).then(([{ math }]) => math)

/** Both optional renderers keep source text readable if loading fails or the view unmounts. */
function useLazyPlugin<T>(enabled: boolean, load: () => Promise<T>): T | null {
  const [plugin, setPlugin] = useState<T | null>(null)
  useEffect(() => {
    if (!enabled) return
    let active = true
    void load().then((loaded) => { if (active) setPlugin(() => loaded) }).catch(() => { /* Keep the plain Markdown fallback. */ })
    return () => { active = false }
  }, [enabled, load])
  return plugin
}
/**
 * TAL-186: server media URLs are relative to the app root (`./api/media?…`, which hardening turns into `/api/media?…`),
 * never to the current route or the origin root.
 */
const urlTransform = (url: string): string => (/^\.?\/api\//.test(url) ? appUrl(url.replace(/^\./, '')).href : url)
/**
 * TAL-2199: an image loads only from this origin (server media, before `urlTransform`); any other shows Streamdown's
 * blocked label. The server already links remote images; this also covers Markdown it never saw, such as a live stream.
 */
const [harden, hardenOptions] = defaultRehypePlugins.harden as [unknown, object]
/** TAL-2217: every id in a reply gets this prefix, so its raw HTML can never shadow an app element such as `#fileInput`. */
const CONTENT_ID_PREFIX = 'user-content-'
const [sanitize, sanitizeSchema] = defaultRehypePlugins.sanitize as [unknown, object]
const REHYPE_PLUGINS = Object.entries(defaultRehypePlugins).map(([name, plugin]) =>
  name === 'harden' ? [harden, { ...hardenOptions, defaultOrigin: window.location.origin, allowedImagePrefixes: ['/'] }]
  : name === 'sanitize' ? [sanitize, { ...sanitizeSchema, clobberPrefix: CONTENT_ID_PREFIX }]
  : plugin) as NonNullable<StreamdownProps['rehypePlugins']>

/**
 * TAL-2715: raw HTML the sanitizer would drop (`<branch-name>`, `<stdin>`, a comment) stays visible as its literal text,
 * so a reply or share page never loses words. HTML the sanitizer keeps (`<details>`, `<kbd>`) still renders.
 */
const ALLOWED_TAGS = new Set((sanitizeSchema as { tagNames: string[] }).tagNames)
const keepsWords = (html: string) => !/<[!?]/.test(html) && [...html.matchAll(/<\/?([a-z][a-z0-9-]*)/gi)].every(([, tag = '']) => ALLOWED_TAGS.has(tag.toLowerCase()))
interface MdNode { type: string, value?: string, url?: string, identifier?: string, children?: MdNode[] }
const showDroppedHtmlAsText = () => function visit(node: MdNode): void {
  if (node.type === 'html' && !keepsWords(node.value ?? '')) node.type = 'text'
  node.children?.forEach(visit)
}
const isFileScheme = (url: string | undefined): boolean => !!url && /^file:/i.test(url.replace(/[\u0000-\u0020\u007f]/g, ''))
/**
 * TAL-3093: unwrap raw `file:` Markdown links to their label before `rehype-harden` runs so `[blocked]` never flashes
 * during live streaming or in non-projected renders. Authorization stays server-owned on settled messages.
 */
const unwrapFileLinks = () => (tree: MdNode): void => {
  const definitions = new Map<string, string>()
  const collect = (node: MdNode): void => {
    if (node.type === 'definition' && node.identifier && node.url && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url)
    node.children?.forEach(collect)
  }
  collect(tree)
  const visit = (node: MdNode): void => {
    if (!node.children) return
    const next: MdNode[] = []
    for (const child of node.children) {
      visit(child)
      const url = child.type === 'link' ? child.url : child.type === 'linkReference' && child.identifier ? definitions.get(child.identifier) : undefined
      if ((child.type === 'link' || child.type === 'linkReference') && isFileScheme(url)) {
        if (child.children) next.push(...child.children)
      } else next.push(child)
    }
    node.children = next
  }
  visit(tree)
}
const REMARK_PLUGINS = [...Object.values(defaultRemarkPlugins), showDroppedHtmlAsText, unwrapFileLinks]

/** TAL-3093: matches a server-projected `./api/file?...` link resolved under this app's mount root. */
function parseProjectedFileLink(rawUrl: string): OpenFileRequest | null {
  const base = appUrl('/api/file')
  let parsed: URL
  try { parsed = new URL(rawUrl, window.location.href) } catch { return null }
  if (parsed.origin !== base.origin || parsed.pathname !== base.pathname) return null
  const sessionId = parsed.searchParams.get('session_id')?.trim() ?? ''
  const path = parsed.searchParams.get('path') ?? ''
  if (!sessionId || !path) return null
  const rawSource = parsed.searchParams.get('source')
  if (rawSource !== null && rawSource !== 'workspace' && rawSource !== 'local') return null
  const source = rawSource === 'local' ? 'local' : rawSource === 'workspace' ? 'workspace' : undefined
  const rawLine = parsed.searchParams.get('line')
  const parsedLine = rawLine && /^\d+$/.test(rawLine) ? Number.parseInt(rawLine, 10) : 0
  const line = parsedLine > 0 ? parsedLine : undefined
  return { sessionId, path, ...(line !== undefined ? { line } : {}), ...(source ? { source } : {}) }
}

/** An in-document link (`#heading`, a footnote) scrolls to its prefixed target within the same reply. */
function jumpWithin(reply: HTMLElement | null, fragment: string): void {
  let id = fragment.slice(1)
  try { id = decodeURIComponent(id) } catch { /* Keep the raw fragment. */ }
  const target = [...(reply?.querySelectorAll('[id]') ?? [])].find((element) => element.id === CONTENT_ID_PREFIX + id)
  target?.scrollIntoView({ block: 'start' })
}
const SHIKI_THEMES: [string, string] = ['github-light', 'github-dark']
// Table Copy needs ClipboardItem, which only a secure context has and no shim can provide.
const CONTROLS = { code: { copy: true, download: true }, table: { copy: window.isSecureContext, download: true }, mermaid: { copy: true, download: true, fullscreen: true, panZoom: true } }

// ponytail: fixed budget so a direct open stays inside the click's user activation (popup blockers); slower answers warn.
const LINK_CHECK_TIMEOUT_MS = 700

const UNANSWERED: LinkCheck = { opens_directly: false, host: null }

function askServer(check: (url: string) => Promise<LinkCheck>, url: string): Promise<LinkCheck> {
  const timeout = new Promise<LinkCheck>((resolve) => { setTimeout(() => { resolve(UNANSWERED) }, LINK_CHECK_TIMEOUT_MS) })
  return Promise.race([check(url).catch(() => UNANSWERED), timeout])
}

export default function MarkdownRenderer({ text, streaming = false, fade = false, className, dir = 'auto', liveTurn = false }: MarkdownProps) {
  const check = use(LinkCheckContext)
  const openFile = use(OpenFileContext)
  const animated = streaming && fade && !prefersReducedMotion()
  const heightRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const wrapper = heightRef.current
    const content = wrapper?.firstElementChild
    if (animated && wrapper && content instanceof HTMLElement) return followHeight(wrapper, content)
  }, [animated])
  const parseBlocks = streaming ? createIncrementalMarkdownParser() : parseMarkdownIntoBlocks
  // Syntax detection selects display assets only; transcript state and link decisions remain server-owned.
  const mermaid = useLazyPlugin(/(?:`{3,}|~{3,})mermaid\b/.test(text), loadMermaid)
  // The existing plugin parses double-dollar math; ordinary prices must not load KaTeX.
  const math = useLazyPlugin(text.includes('$$'), loadMath)
  const plugins = ({ ...PLUGINS, ...(mermaid ? { mermaid } : {}), ...(math ? { math } : {}) })
  // Streamdown opens the dialog only after onLinkCheck settles, so the host is recorded before the dialog renders.
  const hosts = useRef(new Map<string, string | null>())
  // Streamdown re-renders blocks when this object's identity changes, so it follows the checker only.
  const linkSafety: LinkSafetyConfig = ({
    enabled: true,
    onLinkCheck: async (url) => {
      if (url.startsWith('#')) {
        jumpWithin(heightRef.current, url)
        // Streamdown opens a tab when the check passes and the warning when it fails; a jump needs neither, so this check never settles.
        return new Promise<boolean>(() => undefined)
      }
      if (openFile) {
        const fileRequest = parseProjectedFileLink(url)
        if (fileRequest) {
          openFile(fileRequest)
          return new Promise<boolean>(() => undefined)
        }
      }
      if (!check) return false
      const answer = await askServer(check, url)
      hosts.current.set(url, answer.host)
      return answer.opens_directly
    },
    renderModal: (props) => <LinkSafetyDialog {...props} host={hosts.current.get(props.url)} />,
  })
  const body = (
    <Streamdown
      // Static mode replaces the block tree. Keep live-turn widgets mounted after the active tail moves on.
      mode={streaming || liveTurn ? 'streaming' : 'static'}
      parseIncompleteMarkdown={streaming}
      isAnimating={streaming}
      // Streamdown skips `pre`, `svg` and math; inline code is held still in chat.css.
      {...(animated ? { animated: STREAM_WORDS } : {})}
      parseMarkdownIntoBlocksFn={parseBlocks}
      className={`${className ?? 'hermes-prose'}${animated ? ' flow-root' : ''}`}
      plugins={plugins}
      shikiTheme={SHIKI_THEMES}
      dir={dir}
      controls={CONTROLS}
      lineNumbers={false}
      linkSafety={linkSafety}
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      urlTransform={urlTransform}
    >
      {text}
    </Streamdown>
  )
  return (
    <LineEndedContext value={streaming && text.endsWith('\n')}>
      <div ref={heightRef} data-stream-height={animated ? '' : undefined}>{body}</div>
    </LineEndedContext>
  )
}
