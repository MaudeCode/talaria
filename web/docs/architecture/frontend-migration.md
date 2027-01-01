# Frontend architecture: TanStack Start, React, TypeScript

This document describes the browser application. `ARCHITECTURE.md` links here
for the frontend half of the system; the server half is described there.

## 1. Runtime and server ownership

- The TypeScript server (`packages/server`) is the only application server. It owns
  authentication, CSRF, profiles, sessions, filesystem access, processes, agent
  execution, every `/api/*` route, SSE relays, extension sidecar consent and
  proxying, and persistence.
- The browser application is a production-built single-page app: React 19,
  strict TypeScript, TanStack Start in SPA mode, TanStack Router, TanStack
  Query, TanStack Form, TanStack Virtual, Zod 4, Base UI, Tailwind CSS,
  Paraglide JS, Streamdown, `vite-plugin-pwa`.
- The Start plugin runs in SPA mode to produce the prerendered shell and the
  client bundle. The frontend build stays a static artifact served by the
  TypeScript server; Start server functions and server routes are not used.
- The client talks to the server over same-origin REST and SSE. Zod schemas
  in `packages/contracts` describe every payload it reads.

## 2. Repository layout

```
packages/frontend/              editable source (npm workspace "@maudecode/talaria-web-frontend")
  package.json                  (the lockfile is the workspace root's web/package-lock.json)
  vite.config.ts                Start SPA plugin, React, Tailwind, Paraglide, PWA injectManifest
  tsconfig.json                 strict, noUncheckedIndexedAccess, verbatimModuleSyntax
  vitest.config.ts              jsdom environment, setup with jest-dom
  playwright.config.ts          Node Playwright against the built assets + the TypeScript server
  project.inlang/settings.json  Paraglide project (base locale en, all locales)
  messages/<locale>.json        one message catalogue per locale (inlang message format)
  scripts/                      i18n parity gate, route generation, dist finalisation, service worker build
  src/
    client.tsx                  theme/dir boot, base-url freeze, router + query providers
    router.tsx                  route tree, basepath, scroll restoration, not-found, error boundary
    routes/                     TanStack Router file routes (see section 4)
    contracts/                  Zod schemas: http, sse, bootstrap, url, persisted, extension
    api/                        the single typed same-origin client and Query hooks
    stream/                     chat stream reducer, connection, lifecycle hooks
    features/                   UI by domain (auth, onboarding, sessions, chat, composer, panels, settings...)
    shell/                      titlebar, sidebar, layout, shortcuts
    theme/                      skins.ts (tokens and skins), theme.css, components/*.css, tailwind.css, boot.ts, prepaint.js
    i18n/                       Paraglide runtime glue, locale metadata, speech locales
    extensions/                 sandboxed host, bridge, manifest loading
    lib/                        small utilities (persisted JSON, safeNextPath, base url)
    sw.ts                       custom service worker (injectManifest)
  e2e/                          Playwright functional specs
static/dist/                    production output served by the TypeScript server (built, not committed)
  index.html                    prerendered SPA shell with token placeholders
  assets/*.[hash].js|css        hashed chunks
  sw.js, manifest.webmanifest, workbox-*.js
static/brand/                   brand artwork (SVG/PNG favicons, apple touch icon)
```

`static/dist/` is generated and not committed (TAL-379). CI builds it from a clean `npm ci` for the server
tests and e2e suite, `releases/build.py` builds it into every npm package, and the Docker image builds it in a
native `frontend-build` stage, so installs serve the UI without a frontend toolchain. A source checkout runs
`npm run build:fast` itself.

## 3. Build and serving

- `npm run build` in `packages/frontend/` runs: i18n parity gate, Paraglide
  compile, route generation, `tsc --noEmit`, Oxlint, Vite production build with
  `base: './'`, dist finalisation, and the service worker build, writing
  `static/dist/`. `npm run build:fast` skips the gates. Source maps are off unless
  `TALARIA_WEB_SOURCEMAP=1`.
- Determinism: Vite's content hashes are stable for identical inputs; the build
  strips timestamps and sorts precache entries.
- The server serves the shell from `static/dist/index.html` for the SPA allowlist
  (section 4). It substitutes three placeholders at request time:
  `__WEBUI_VERSION__`, `__BASE_HREF__` (a relative depth prefix such as `./`
  or `../`, computed from the request path so subpath mounts need no
  configuration), and `__LANG__` for the `<html lang>` attribute. No CSRF token,
  language JSON, upload limit, or extension config is embedded in HTML any
  more; the client fetches `/api/bootstrap`.
- Hashed assets are served from `<mount>/assets/*` (the shell references them as
  `./assets/<hash>` relative to its base href) and, for tooling, from
  `/static/dist/assets/*`; both carry immutable caching and are auth-exempt.
  `/sw.js` maps to `static/dist/sw.js` with `Service-Worker-Allowed: /` and
  `Cache-Control: no-store`. `/manifest.json` and `/manifest.webmanifest` map to
  the generated manifest.
- The base URL is frozen once: `client.tsx` (`lib/appRoot.ts`) reads `document.baseURI`, writes the
  absolute value back to the `<base>` element so later `pushState` navigations
  do not move it, exposes it as `appRoot`, and gives TanStack Router
  `basepath = appRoot.pathname`. All API and asset URLs derive from `appRoot`.

### Development server

`TALARIA_WEB_DEV_PROXY=http://127.0.0.1:8797 npm run dev -- --host 0.0.0.0 --port 8798` (from `packages/frontend/`) serves
the app from source with hot module replacement. The Vite dev server forwards `api/`, `static/`, `extensions/`,
`plugins/`, and `dashboard-plugins/` requests at any mount depth to the server named in the variable, which
keeps state, sessions and auth; everything else is served by Vite. The dev document has no server-injected `<base>`,
so `freezeAppRoot` treats the origin root as the mount in development (`import.meta.env.DEV`). Without the variable,
`npm run dev` runs the bare Start dev server. Passkey-only authentication is not supported through a loopback dev
origin because WebAuthn credentials remain bound to the deployed hostname; password authentication remains usable.

From `web/`, `talaria-web ctl start --remote` is the attached wrapper for
this mode. It reads `TALARIA_WEB_DEV_PROXY` from the ignored `.env`, binds the
local frontend to loopback, and forwards any remaining arguments to Vite.

## 4. Routing contract

TanStack Router owns canonical URLs, path and search parsing, navigation,
history, scroll restoration, not-found, and route error boundaries. Routes are
file-based under `packages/frontend/src/routes/`:

| Route | Purpose | Auth |
|---|---|---|
| `/` | Chat: restores the last session or shows the empty state. Validated search: `session`, `session_id` (redirect to `/session/$id`), `source`, `action` (`new-chat`). Legacy `#settings` and `#sessions` hashes redirect. | required |
| `/session/$sessionId` | Chat for one session. Encoded id validated by `SessionIdSchema`. | required |
| `/open?session=$sessionId` | iPhone Handoff entry. Replaces the URL with the chat's canonical route or opens the chat list if the server cannot find it. | required |
| `/tasks`, `/tasks/$jobId` | Scheduled jobs | required |
| `/kanban` | Kanban board; board and filter state in validated search params | required |
| `/skills`, `/skills/$name` | Skills | required |
| `/memory` | Memory, notes | required |
| `/todos` | Current task list | required |
| `/insights` | Insights; `days` search param | required |
| `/settings`, `/settings/$section` | Settings; `section` is a `SettingsSectionSchema` id, Profiles, Spaces (`workspaces`) and Logs included. Validated search: `tab` (Tools), `name` (Profiles), `file`, `level`, `query`, and `tail` (Logs). Retired ids, and `/settings/agent`, redirect to the section that replaced them | required |
| `/profiles`, `/workspaces`, `/logs` | Redirect to `/settings/profiles`, `/settings/workspaces` and `/settings/logs`, search kept | required |
| `/ext/$extensionId` | Sandboxed extension panel | required |
| `/onboarding` | First-run wizard | required (server) |
| `/login` | Login | none |
| `/share/$token` | Public read-only share | none |
| `*` | Client not-found for allowlisted prefixes only | |

The server serves the shell for exactly these prefixes: `/`, `/index.html`,
`/open`, `/session/`, `/tasks`, `/kanban`, `/skills`, `/memory`, `/workspaces`,
`/profiles`, `/todos`, `/insights`, `/logs`, `/settings`, `/ext/`, `/onboarding`,
`/login`, `/share`. Everything else keeps its server owner (`/api/*`, `/health`,
`/static/*`, `/sw.js`, `/manifest.*`, `/extensions/*`, `/plugins/*`,
`/dashboard-plugins/*`, `/favicon.ico`, `/search`) or returns 404. The
allowlist lives in `packages/server/src/spa.ts` and is tested in
`packages/server/src/spa.test.ts`.

Unauthenticated requests to protected shell routes still receive the server's
302 to `/login?next=<safe path>`. The client never decides authorization; it
only renders what the server allows.

## 5. State ownership

| Concern | Owner | Notes |
|---|---|---|
| Bookmarkable URL state | TanStack Router | path params, validated search schemas (Zod), hash |
| Server resources (sessions list, session metadata, settings, profiles, models, panels) | TanStack Query | keys in `api/queryKeys.ts`; mutations invalidate by key family; profile switch resets the whole cache |
| Active chat stream | `stream/` reducer store (`useSyncExternalStore`) | connection state, event projection, in-flight turn, approvals/clarify prompts, metering, notices; never routed through Query |
| Local interaction state | React component state | menus, drafts before persist, collapse toggles |
| Persisted browser state | `lib/persisted.ts` | validated JSON only (`schemas/persisted.ts`); keys keep their legacy names where semantics are unchanged (`hermes-theme`, `hermes-skin`, `hermes-lang`, `hermes-webui-session`, `hermes-webui-sidebar-collapsed`, `hermes-webui-tab-order`, `hermes-webui-hidden-tabs`, `hermes-font-size`, `hermes-full-width-chat`, `hermes-chat-width`, `hermes-rtl`) |
| Extension channels | `extensions/host.ts` | one `MessageChannel` per iframe, nonce and version handshake, capability table from the sanitized manifest |
| Service worker state | `sw.ts` | precache list injected by the build; runtime caches for hashed assets only |

React Compiler owns memoization in compiled components and hooks. Oxlint forbids manual
`useMemo` and `useCallback` outside `VirtualHistory`, the sole compiler bailout, and test support.
Keep `memo` on rows rendered in loops, where the parent cannot cache each item independently.
The compiler coverage test checks every shipped source file and the chat hot path.

Composer draft keystrokes stay in `Composer`. Its compiler-cached `ComposerControls` groups,
attachment tray, context ring and notices retain their props while typing. Clarification
answer text is also composer-local, keyed by session, prompt, step and choice revision;
`useClarify` owns step progression and selected choices. A refused final answer restores
the same local text, while choosing an option or advancing a step replaces it. Model
picker rows mount only while the menu is open and surviving search results retain their
memoized labels. Search menus use `Menu`'s initial-focus target so a delayed popup
focus cannot interrupt typing; Escape still returns focus to the trigger. The auxiliary-model
custom id input owns its own draft.

Session and project writes keep submitted values in a separate, ephemeral resource-intent query.
`useResourceMutation` owns that intent across row menus, the sidebar and the chat header, and fences
completion against the current connection context. Reconciliations coalesce per query client and context;
every owner waits for a fresh pass covering all completed writes, including confirmed deletions.
The snapshots above retain server values and order;
pending labels and colors never become authoritative metadata or enter boot persistence. Confirmed
deletions purge their cached list entries and per-session queries. A failed reconciliation offers a
read-only retry, and project creation reconciles even after its query's last observer unmounts.

Ordinary settings use a separate `settings-intents` query for immediate local presentation.
`app/settings.ts` owns the allowlist and per-field write ordering across all settings readers;
security, effective policy, model/integration choices, and update controls remain confirmed.
Disjoint writes run concurrently, repeated edits to a field persist in submission order, and
late full responses cannot replace another field's confirmed write. Completion is fenced by
the connection context and query-cache identity. Pending values never enter boot snapshots.
Numeric TextInput drafts clear when their owning save settles; a newer incomplete edit stays local.

Settings readers select the same fields from confirmed data and optimistic writes.
`useSetting` reads one field; `useSettingField` declares a section's read set.
Equal-data refetches leave data readers unchanged. Shell navigation subscribes to
the active panel, with separate selectors for session-only controls and extension paths.

Kanban uses the same resource-intent owner for card actions, both ends of a dependency,
bulk card changes, board selection and lane preferences. Its reconciliation queue is separate
from session/project reads. Owners on one board coalesce the union of their required board, stats
and task snapshots; unrelated failed task/board reads never gate a completed write. Board
selection reconciles the authoritative board list independently of destination reads. Requested statuses and dependencies are pending labels;
server
columns, actions, links, readiness and lanes remain authoritative. A board switch reads the
explicit destination immediately, uses no previous-board placeholder, and locks writes until
reconciliation finishes. Failed reconciliation retains the intent and offers a read-only retry.

## 6. Contracts

- `packages/contracts` defines every request body, response, `/api/bootstrap` and SSE
  event (a discriminated union by wire name); the frontend imports them from
  `@maudecode/talaria-web-contracts` directly.
- `packages/frontend/src/schemas/` holds the frontend's own Zod 4 schemas: the
  normalized `ApiError`, URL search params, persisted state, and extension protocol
  messages.
- `packages/frontend/src/api/client.ts` is the only module that calls `fetch` or
  constructs `EventSource`. It resolves same-origin URLs from `appRoot`, adds
  the CSRF header to unsafe same-origin requests (except `/api/auth/login` and
  `/api/csp-report`), coalesces identical idempotent requests, retries network
  failures, redirects once on 401, parses the response
  with the endpoint schema, and returns typed values. An Oxlint rule fails the
  build on any other `fetch`/`EventSource` use.
- Captured live payloads under `packages/frontend/src/schemas/__fixtures__/live/`
  must parse with the client's schemas (`schemas/fixtures.test.ts`).
- `packages/frontend/src/schemas/adapters/memory.ts` is an in-memory contract
  server built from the schemas; component tests run the real hooks against
  it.

## 7. Bootstrap endpoint

`GET /api/bootstrap` returns public runtime configuration and initial state in
one validated payload: `webuiVersion`, `maxUploadBytes`, `csrfToken` (empty
when unauthenticated or auth disabled), `language` (the explicitly saved
setting, empty when none is saved or unauthenticated), `browser_language` (the
request's negotiated `Accept-Language` locale, or `en`), `auth` (the
`/api/auth/status` payload), `onboarding` (`needs_onboarding`), `profile`
(active profile summary), `features` (dashboard link availability, terminal
remote backend, extension platform enabled). It replaces the inline
`window.__HERMES_CONFIG__`, `__TALARIA_WEB_BUNDLE_VERSION__`, and
`__HERMES_EXTENSION_CONFIG__` globals. It is served without authentication
because it contains no secrets before login; the CSRF token is included only
for an authenticated session cookie. An authenticated payload also carries
`shell`: the bodies of `/api/settings`, `/api/profiles`, `/api/workspaces` and
`/api/projects`, which the client seeds into those queries so a cold load skips
the four reads. The server omits `shell` when any of them fails or takes longer
than its budget, and the client then reads them as before.

## 8. Chat streaming

`stream/reducer.ts` is a pure reducer over the SSE union. `stream/connection.ts`
owns the `EventSource` lifecycle: open after `POST /api/chat/start`, reconnect
through `GET /api/chat/stream/status`, journal replay with `after_seq` and
`after_event_id`, and teardown. Every lifecycle exit is a reducer action with a
test: `done`, `stream_end`, `apperror`, `cancel`, legacy `error`, reconnect,
replay, session replacement, profile change, and unmount. Invariants from
`docs/rfcs/webui-run-state-consistency-contract.md` and
`docs/rfcs/live-to-final-assistant-replies.md` are asserted in
`packages/frontend/src/stream/reducer.test.ts`.

The chat controls retain their published snapshot across text-only updates and
replay-cursor advances. `Transcript` subscribes to the complete published turn
itself, so streamed text and reasoning update without rendering the composer and
side panel again. Every other turn field still invalidates the controls, including
prompts, errors, warnings, connection state and settlement. Controlled transcript
views continue to render their supplied `live` prop.

Unvirtualized settled rows share a layout/style-contained history block, separate
from the changing live tail. Its height remains content-sized; the existing row
containment keeps history searchable and lets reader anchors measure visible rows.
The opt-in virtualizer leaves the scroll position to the transcript. TanStack's own
size-change correction is off, because on iOS WebKit it deferred corrections and
replayed their sum after scrolling stopped. After every virtual commit, the reader
anchor (the first visible row, or a `?msg=` target until the reader moves) holds its
place, and the virtualizer keeps that row mounted so a measurement cannot unmount it.

The live user bubble keeps one row object per text and attachments, so token
frames render only the live turn. Row actions read the session through a ref, so a
turn start or end, a `notices` or `session_goal` cache write, or a refetch leaves
settled rows unrendered. The compiler-cached side panel takes stable handlers and skips
the chat's turn-state renders; its inactive pages sit in a hidden `Activity`, and
its Agents queries run only while the panel is open.

Passive navigation closes the transport and invalidates pending status/settlement
requests, retaining each existing `LiveTurn` with its cursor in the same store.
Returning paints that turn immediately and reconnects from its last applied event.
Inactive turns are evicted oldest first above 20 turns or 2,000,000 serialized
characters (the boot snapshot's size convention). Eviction drops display and
cursor together; the next attach uses the server's cold-replay cursor. Fresh
detail retires a retained run that ended or was replaced while disconnected.
An observed terminal frame keeps its transient continuation-link metadata until
navigation or the next run. Deletion, logout, authentication loss,
and profile/context resets clear the corresponding turns and pending work.
This cache is process-local and does not survive a reload.

## 9. UI, styling, accessibility

- Theme system: `packages/frontend/src/theme/skins.ts` is the single source of truth
  for tokens and skins (palette, semantic and component tiers; 21 `SkinSpec`
  entries as data; `renderThemeCss`). The `hermesTheme` Vite plugin serves the
  rendered cascade as `virtual:hermes-theme.css` and the skin keys and traits the
  boot path reads as `virtual:hermes-skin-meta`, so the token tables stay out of
  the layout; `tailwind.css` maps the same names into `@theme` so utilities consume tokens; component sheets under
  `theme/components/` (in `@layer app`, after utilities) never mention a skin
  or a theme and carry no colour literals (enforced by `skins.test.ts`).
  Structural per-skin variants are one of two traits (`square-controls`,
  `card-sessions`). `skins.test.ts` validates every skin's token contract and
  generated CSS.
- Base UI provides dialogs, alert dialogs, menus, popovers, tooltips, tabs,
  selects, comboboxes, and focus management. The composer command palette uses
  Base UI Combobox; the approval card keeps its inline placement but uses the
  Base UI focus trap semantics.
- Icons: `lucide-react`. Brand artwork: `static/brand/`.
- Reduced motion, RTL (logical properties), safe areas, 44px touch targets,
  accessible names, and live regions are preserved; RTL behaviour tests run in
  `dir="rtl"`.

## 10. Localisation

Paraglide JS compiles `packages/frontend/messages/<locale>.json` into tree-shakeable
message functions with per-locale chunks. Boot precedence (`i18n/runtime.ts`) is
the explicitly saved server `language` setting from bootstrap, then
`localStorage` (`hermes-lang`), then bootstrap's `browser_language` (the server's
`Accept-Language` negotiation over the shared catalog in
`packages/contracts/src/locales.ts`), then `en`. The negotiated language is never
persisted as a choice. No locale path segments. `packages/frontend/scripts/i18n-gate.mjs`
fails the build when English is missing a key any locale defines, when
placeholders differ between English and a translation, or when a locale has a
key English lacks. Plural forms for tool summaries are message variants.

## 11. Rendering

Streamdown renders Markdown with the `code` (Shiki), `mermaid`, `math`
(KaTeX), and `cjk` plugins only. Hermes structures (tool calls, reasoning,
approvals, clarification, file links, media, subagents, background processes,
goals, todos, lifecycle status) are typed React components fed from the stream
reducer and session payload, never Markdown strings. The only HTML sink is
Streamdown's own sanitized renderer; `dangerouslySetInnerHTML` is forbidden by
lint outside `packages/frontend/src/features/chat/render/`, which contains no
such use today. A settled `svg` fence opens in the image lightbox as an `<img>`
data URI, so its markup never joins the document and runs no scripts (TAL-2678).
The Markdown corpus lives in
`packages/frontend/src/features/chat/__fixtures__/markdown/`.

While a reply streams, `MarkdownRenderer` extends Streamdown's block parser with
a per-renderer cache. Only blocks ending at a blank line before an unindented,
non-list successor settle; Streamdown still owns fence, list, HTML and math
grouping. Subsequent frames parse the unsettled tail. Footnotes, reference
definitions and non-raw parser output use the full parser, and replaced or
shortened text invalidates the prefix. Ending the stream discards the cache and
renders the full static document. LF, CRLF and whitespace-only blank lines are
supported. Newline normalization retains original source offsets, and blank tabs
use spaces only in the block lexer's input; rendered code retains its whitespace.
This cache owns display parsing only.

### Turn activity projection

`packages/frontend/src/features/chat/turnActivity.ts` projects live reducer segments
and persisted assistant rows into the same ordered worklog. Explicit run/turn IDs
and user boundaries keep turns separate; grouping retains the final raw message
index for transcript actions. Existing `_anchor_activity_scene` rows are used when
present, with omitted history loaded from the existing anchor-scene endpoint.
`TurnActivityView` renders consecutive support rows as nested groups and keeps the
final answer outside the completed-turn disclosure. Disclosure preferences are
renderer-only, scoped by profile/session/turn, and bounded to 200 choices per chat.

## 12. Extensions

The unified sandboxed extension platform is specified in
[`extension-protocol-v1.md`](extension-protocol-v1.md) with the migration guide
in [`extension-migration-guide.md`](extension-migration-guide.md). In summary:
every extension UI runs in a sandboxed iframe served from `/extensions/` or
`/plugins/`; the host and the iframe communicate over a dedicated
`MessageChannel` after a nonce and version handshake; every message is
validated with Zod, bound to the owning iframe and extension id, checked against
declared capabilities, and bounded in size; skins are validated theme-token
maps; TTS and lifecycle hooks are opt-in capabilities; sidecar access goes
through the server-owned consented proxy. Legacy injection and globals are gone.

## 13. PWA, assets, security

- `vite-plugin-pwa` in `injectManifest` mode with `packages/frontend/src/sw.ts`
  precaches the hashed shell, cleans obsolete caches on activate, serves the
  offline shell for navigations, and never caches API responses. Update flow:
  `registerSW` with a prompt, `skipWaiting` on user confirmation, reload on
  `controllerchange`.
- CSP: `script-src 'self'` (no `'unsafe-inline'`, no CDN), `worker-src 'self'
  blob:`, `style-src 'self' 'unsafe-inline'` (inline `style` attributes from
  the rendering libraries; no inline `<style>` blocks), `font-src 'self' data:`,
  `connect-src` unchanged. `frame-src` unchanged (`'self'` plus operator
  extras) for sandboxed extension frames.
- Auth cookies, CSRF, profile scoping, authorization, and redirects are
  server-owned. Root and route error boundaries render retry and reload
  actions.
- Dependencies are pinned by the workspace lockfile `web/package-lock.json`.
  Update and audit from `web/` with `npm outdated -w packages/frontend`,
  `npm audit`, then `npm update <pkg> -w packages/frontend` followed by
  `npm run build -w packages/frontend`.

## 13a. Shell boot and geometry

- **Boot.** `packages/frontend/src/theme/prepaint.js` is a blocking classic script in
  `<head>` (a hashed asset, never inlined as a `data:` URL, precached by the
  service worker) that applies the persisted theme, skin, collapsed sidebar and
  workspace-panel state before first paint. While `#app` is empty, pseudo-element
  rules in `shell.css` draw the frame (sidebar column and main card). The query
  client hydrates a `dehydrate()` snapshot of the shell queries from
  `hermes-boot:queries` (validated with the contract schemas on the way in,
  stale on arrival, written in idle time after a 500 ms debounce and
  synchronously on `pagehide`, skipped when no kept query's data changed). Logout, completed password/passkey login and expired-auth redirects
  share `resetIdentityCache()`. It retires query-cache persistence subscriptions,
  cancels their timers and queries, clears their caches, and removes the
  `hermes-boot:` and last-session keys. A separate browser-storage generation
  fences still-open clients from writing after a reset, even before their
  storage event arrives. A client that detects a foreign reset retires its cache
  and reloads the tab so mounted observers reconnect through a fresh client.
  Snapshots carry that generation and only hydrate into
  matching clients. Legacy snapshots remain readable before the first reset.
  The chat view
  assumes a session has content until its transcript says otherwise; only a
  session remembered in `hermes-webui-session-empty` opens in the hero layout.
- **Stylesheets** are imported by the root route, not the client entry, so the
  dev document links them in `<head>` too.
- **Shell geometry.** The main pane has no outer margin; the sidebar, in both
  of its states, and the workspace panel carry `.seam`
  children, card-coloured concave fillets built from radial gradients, the same
  construction as the workspace edge tab's joins. The side columns stack above
  `.composer-wrap` so their resize handles are never covered. Both resize
  highlights stop one seam radius short of the top and bottom and the seams draw
  an accent ring along their arc on hover.
- **Component sheets** keep every rule inside their `@layer app{}` block; an
  unlayered rule outranks layered ones regardless of specificity.
- **Dev server.** See "Development server" in section 3.

## 14. Testing

| Layer | Command | Covers |
|---|---|---|
| Types | `npm run typecheck` | strict TS, no emit |
| Lint | `npm run lint` | TS/React, service worker, contract rules |
| Unit | `npm run test` (Vitest) | contracts, reducer, router search schemas, Query invalidation, forms, extension protocol, PWA helpers, rendering adapter, hostile corpus |
| Behaviour | Vitest + RTL | focus, keyboard, live regions, forms, dialogs, menus, comboboxes, error states, reduced motion |
| End to end | `npm run e2e` (Node Playwright) | navigation, hard refresh, chat lifecycle on the replay sidecar, reconnect, auth, onboarding, extensions, PWA update, subpath mount at desktop and mobile viewports |
| Server | `npm test -w packages/server` | SPA allowlist, bootstrap, auth/CSRF/profile boundaries, share, extension assets/sidecars, 404s, contract fixtures |
| Packaging | `releases/build.py`, Docker smoke | the npm package and container include `static/dist/` |

Tests pin clocks, locale (`en`), data, and viewport for deterministic browser
checks.
