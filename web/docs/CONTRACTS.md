# Project Contracts

This is the index of Talaria Web's contracts, RFCs, design constraints, and
review expectations. It routes you to the source documents; follow each
document's own status and scope.

Use it when starting a change so the relevant contract is visible before code
is edited.

## Start here

- [`AGENTS.md`](../AGENTS.md): entry point for AI assistants, safety rules,
  and the change guidelines.
- [`README.md`](../README.md): product overview, quick start, configuration,
  and docs index.
- [`ARCHITECTURE.md`](../ARCHITECTURE.md): components, module layout, state
  ownership, and design constraints.

## Runtime, durability, and state contracts

- Server-owned derivation: clients are display-only. The server computes every
  value a client renders and ships it through `packages/contracts`; see
  server-owned state in the root [`AGENTS.md`](../../AGENTS.md).
- Public shares (`GET /api/share/{token}`) return 404 for unavailable links,
  including when the server cannot confirm the stored owner. An unexpected
  share read failure returns a generic 500 error with `retryable: true` for
  manual retry. The browser can also retry failures without an HTTP response.
- [`docs/rfcs/webui-run-state-consistency-contract.md`](rfcs/webui-run-state-consistency-contract.md):
  consistency rules for streaming, recovery, replay, model-context
  reconstruction, compression, and sidebar metadata, plus the review
  checklist for run-state changes.
- [`docs/rfcs/live-to-final-assistant-replies.md`](rfcs/live-to-final-assistant-replies.md):
  product model for long-running assistant replies: live process text, tool
  activity, recovery, terminal outcomes, display projections (Compact
  Worklog, Transparent Stream, Final answer only), and the final-answer
  boundary. The server stamps each message's `_turn_id` and attaches every
  completed turn's `activity_scene_v1`; every terminal chat frame carries
  `terminal_state` (`TurnTerminalStateSchema`). Web and iOS render those
  fields and derive none of them.
- [`docs/rfcs/session-sse-contract-v1.md`](rfcs/session-sse-contract-v1.md):
  chat and per-session SSE event names, `event_id` cursors and resume, the
  run-journal replay source, `session_snapshot` fallback, the session detail
  `transcript_seq` cursor, and persisted tool-call outcomes.
- [`docs/sse-streams.md`](sse-streams.md): every SSE endpoint, approval and
  clarify prompts, the merged sidebar stream, heartbeats, and the live
  dictation WebSocket.
- [`docs/remote-workspaces.md`](remote-workspaces.md): remote terminal
  profiles (SSH, Docker), target-side path preservation, and the
  `profileSupportsLocalIo` host-isolation gate.
- [`docs/architecture/sidecar-rpc.md`](architecture/sidecar-rpc.md) and
  [`docs/architecture/agent-api-contract.md`](architecture/agent-api-contract.md):
  the sidecar RPC that is the server's only boundary to Hermes Agent, and the
  tested Agent identity.
- [`docs/architecture/contract-package.md`](architecture/contract-package.md):
  the `packages/contracts` layout and the committed OpenAPI document.
- [`docs/rfcs/README.md`](rfcs/README.md): RFC conventions and index.
- Insights ranges (TAL-1117): `GET /api/insights` reads a trailing `days`
  preset (1 to 365, default 30) or, with `start` and/or `end`, a custom range on
  the server's calendar and time zone. An endpoint is a `YYYY-MM-DD` day (a
  whole day: from its midnight, through the next) or exact unix seconds (a
  half-open `[start, end)` bound). An omitted end, or one after the clock, runs
  through now; an omitted start opens the preset's trailing window ending on
  the end's last day. Reversed endpoints swap roles, a range longer than five
  calendar years keeps its last five, and a range past 366 days buckets
  `daily_tokens` by month. A blank, impossible, pre-epoch or out-of-range
  endpoint, or a start after the clock, serves the preset instead. The
  response's `range` names the interval served (`mode`, bounds, days,
  `timezone`, `bucket`, `today`), any `fallback_reason` and `adjustments`;
  totals and every chart admit the same sessions from the session index and
  state.db. Clients send dates as typed and render `range`;
  `contracts/fixtures/insights-range.json` is the shared example.

## Authentication contracts

- [`docs/native-oidc-auth.md`](native-oidc-auth.md): native-app OIDC handoff
  endpoints, state ownership, PKCE and server binding, callback contents,
  single-use exchange, cancellation, and compatibility behavior.

### Owner-only routes

The auth gate (`packages/server/src/auth/gate.ts`) decides owner authority for
every route below, on the normalized request path, before any handler runs. A
session without `can_manage_server` gets `403 {"error":"Owner session required"}`;
an owner session, and a server with auth off, pass as before. Who holds owner
authority (including a profile-bound OIDC login with the owner claim) is defined
in [security-model.md](security-model.md#1-who-is-trusted-for-what).
`src/auth/gate.test.ts` owns the matrix.

- Every method: the `OPERATOR_ONLY_PATHS` list, `/api/groups` and everything
  under `/api/groups/`, `/api/terminal/` (the host terminal, its output stream
  included; it runs a shell outside the agent's approval cards and the
  profile's toolsets), and `/api/onboarding/oauth/` (a device-code sign-in
  saves a provider credential).
- Every method but GET and HEAD: `/api/mcp/servers` and `/api/mcp/servers/{name}`
  (a server's `command` runs on the host with the next chat; non-owners propose
  servers through `/api/proposals`), `POST /api/providers` (writes a key),
  `POST /api/env-keys` (writes a profile `.env` key; `GET /api/env-keys` stays
  open as masked read-only for the caller's active profile, and
  `POST /api/env-keys/delete` is in `OPERATOR_ONLY_PATHS`, TAL-2660) and
  `POST /api/speech/voice` and `POST /api/speech/voice/key` (the speaking voice's
  engine, voice, model and key, TAL-2854: the engine may be paid or run a host command).
- Listed in `OPERATOR_ONLY_PATHS` since TAL-2201: `/api/onboarding/setup`,
  `/api/onboarding/probe`, `/api/onboarding/complete`,
  `/api/providers/self-hosted`, `/api/providers/delete` and
  `/api/dashboard/config`, which re-point a profile's model endpoint, write or
  remove provider credentials, or make the server fetch a URL.

`POST /api/model/set` and `POST /api/default-model` stay open for picking a
model and its `advanced.service_tier`, but a non-owner whose `advanced` carries
`base_url`, `api_key` or `api_key_clear` gets the same 403: those re-point the
route or write its credential.

A cron create or update takes only the fields its route contract lists and
answers 400 naming any other, the scheduler's run bookkeeping included; the
sidecar also refuses what the Agent's own `cronjob` tool refuses (a flagged
prompt, a stored credential sent to another origin, a missing Bot Chat
profile) with the Agent's wording (TAL-2297).

A cron create or update stays open to non-owners, except that a body carrying
`script` or `no_agent`, giving the job a monitor script it does not already
have (a `monitor` that is not a URL, or `monitor_script`), or delivering to a
Group Chat room (`room:`), is refused with the same 403. The server ships the
matching capability fields: `GET /api/mcp/servers` answers a non-owner with
`toggle_supported: false` and every row's `can_toggle`, `events.can_edit`, `tool_filter.can_edit` and
`cost_policy.can_edit` false, `GET /api/commands` lists `/terminal` for no
client, and `POST /api/commands/classify` answers `/terminal` as unsupported. Web hides Terminal, provider setup, MCP edits and a task's script
fields by `auth.can_manage_server` and those fields; a non-owner's task save
leaves `script` and `no_agent` out, so the stored values stay.

When a change touches streaming, recovery, replay, compression, context
reconstruction, cancellation, approval/clarify, session metadata, or run state,
read the relevant RFC before editing. In the PR description, name the state
layer or event/control surface affected and include a regression test or manual
verification for the relevant invariant.

## Frontend application contracts

- [`docs/architecture/frontend-migration.md`](architecture/frontend-migration.md):
  the browser application architecture: TanStack Start SPA shell,
  Router-owned URLs, Query-owned server state, the reducer-owned chat stream,
  Zod contracts, Paraglide localisation, Streamdown rendering, PWA build, CSP,
  and the build/serve pipeline for `static/dist/`. Start here for any change
  under `packages/frontend/`.
- [`docs/architecture/extension-protocol-v1.md`](architecture/extension-protocol-v1.md)
  and [`docs/architecture/extension-migration-guide.md`](architecture/extension-migration-guide.md):
  the sandboxed extension protocol and the migration path from the injection
  and dashboard-plugin interfaces.

## UI, UX, and theme contracts

- [`DESIGN.md`](../DESIGN.md): the calm-console direction: conversation first,
  quiet metadata, restrained accents, and progressive disclosure for debugging
  detail.
- [`docs/UIUX-GUIDE.md`](UIUX-GUIDE.md): contributor-facing synthesis of the
  UI/UX principles.
- [`THEMES.md`](../THEMES.md): the theme and skin axes, the token vocabulary in
  `packages/frontend/src/theme/skins.ts`, and extension skins.

For UI or UX work, attach before/after evidence to the PR, verify desktop,
narrow, and mobile states, and prefer stable class/data hooks over one-off
visual behavior.

## Choosing the relevant contract

Before editing, identify which contract family the task exercises. This is a
routing check, not a request to read every document. When it helps clarify
scope, add this note to the PR or task handoff:

```markdown
## Contract Routing

Task type:
Touched areas:
Relevant docs:
- `AGENTS.md`
- `docs/CONTRACTS.md`
- <subsystem-specific documents>
Scope boundaries:
Evidence needed before claiming done:
```

## Contract changes

`GET /api/sessions` and sidebar-filtered `GET /api/sessions/search` include
the live stream's `run_status` on each row. It uses the same phases and tool
redaction as session detail. Rows without a live stream or current status
carry null. Older servers can omit the field.

Chat detail, `GET /api/session/usage`, and chat metering may include
`prompt_cache`. The server classifies the Agent's cache as `cold` or `live`,
with an estimated Unix-seconds deadline and remaining duration for `live`.
The field is absent when the Agent cannot report a lifetime. Idle renewals
and server-clock expiry wake the existing session stream for a fresh owner
read. The context inspector still reads its detailed cache window on opening.

`GET /api/profiles` and the bootstrap profile list send `model_label` and
`provider_label` for the profile's configured selections. Each field is null
when its selection is unset. The raw `model` and `provider` values remain
available for matching. Older servers and profile mutation responses can omit
the labels. See `contracts/fixtures/bootstrap-shell.json` for examples.

A transcript pages by row id. `GET /api/session` takes `before_id`, the oldest
`message_id` the client holds, and returns the rows before it. Every page names
its `first_id` and `last_id`, says in `has_older` whether rows precede it, and
carries the `revision` of the transcript it was read from, equal on every page
of an unchanged transcript. Pages meet exactly at the cursor, so rows added
behind it move nothing, and a page starts early enough to hold the call of every
tool result in it. When the row is gone (undo, edit, clear) the read answers 409
`stale_cursor`, and the client reloads the tail. `msg_before` and
`_messages_offset` count positions and serve older clients only.

Chat Find uses `GET /api/session/find`. Authenticated `GET /health` advertises
`session_find: true` when the response names rendered assistant text blocks.
Matches carry the row's `message_id` and a half-open UTF-16 range. A user
message's range starts at the beginning of its body. An assistant range is
relative to the text block identified by its digest and occurrence. Hidden
Markdown link destinations and folded work do not produce matches. Older
servers omit the capability, so the App leaves the Find action hidden.

Scheduled task delivery choices also include loaded messaging plugins whose home
destination resolves in the requesting profile, even when the plugin has no
cron environment variable. This uses the Agent's dry-run resolver when available.

Scheduled task delivery choices include manageable Group Chats from the requesting
profile's existing room catalog, using the caller's native grant. Choices require
the Agent's room-delivery parser. Named-profile targets carry `@profile`.
Job responses expose `deliver_label`, the redacted room name when that target is
known and accessible, otherwise the stored target or `local`. This display field
does not change persisted delivery targets or start a room service.
Authenticated callers need the same server-owner authority as the Group Chat
routes to read room choices or resolved names, create or edit a room-delivering
task, resume it, or run it manually. This includes mixed/list targets, failure
delivery and room origins. Ordinary non-room tasks retain their existing access.

`GET /api/crons` and `GET /api/crons/recent` use the job's `last_run_at`.
When it is missing or null, both accept an older Agent's numeric or ISO
`last_run`. The recent feed returns valid completion times strictly after
`since` in Unix seconds, newest first.

Task completion notices use terminal execution IDs from the job's physical
Agent store. `GET /api/crons` projects the same visible notices as the owner's
inbox, with an unread marker and the latest retained execution. Clients that
support the `tasks.history` destination request `cron_completions=1` when
listing or clearing notifications. The destination carries the task ID, store
profile and execution ID. A read targets the notification UUID. Opening the
inbox, the task or its saved output leaves the completion unread. The history
and run file routes take an optional `job_store` to resolve the task in that
store under the same managed-task policy. Hermes output filenames have only
second precision and carry no execution ID. Each task also carries
`notify_on_success` and `notify_on_failure` (default `true`): turning either off
suppresses inbox notifications, unread markers, and toasts for matching outcomes
(`succeeded`, or `failed` and `cancelled`), and hides previously recorded notices
of that outcome. `GET /api/crons` advertises `notification_controls_supported: true`
so older-server clients omit those strict-schema write fields when absent.

A PR that intentionally changes an existing contract includes a
`Contract Change` section in its body with the previous contract, the new
contract, the affected docs and tests, and the compatibility or migration
reason. Contract tests and their docs move together; a test must not silently
redefine a contract by asserting the opposite behavior.

Sidebar outside-source discovery and display (TAL-3120): the server discovers
every non-built-in `sessions.source` in `state.db` with at least one visible
session (honoring `state_meta` policy overrides and deleted tombstones) under
canonical id `source:<normalized-raw>` (`^source:[a-z0-9][a-z0-9._-]{0,63}$`).
`settings.json` persists `sidebar_source_display` (`hidden`, `grouped`, or
`inline`) per canonical source id, with two-way sync against the six legacy
`show_*_sessions` booleans (`cron`/`webhook` default to `grouped`, other
built-ins to `inline`, newly discovered custom sources to `grouped`). `GET` and
`POST /api/settings` return `sidebar_sources` (the six built-ins in canonical
order followed by discovered and configured custom sources sorted by label) and
count all entries in `outside_chats_shown`/`outside_chats_total`. Discovered
custom sources and grouped built-ins are excluded from the 20-row interactive
window and queried in bounded per-source windows. `GET /api/sessions` and
sidebar-filtered `GET /api/sessions/search` stamp `source_display_id` on rows
and emit generalized `sidebar_groups` with `collapsible`, `count`, `truncated`,
and `source_id` (`scheduled` for `cron`, `webhook` for `webhook`, built-in id,
or `source:<raw>`). Shared example: `contracts/fixtures/sidebar-sources.json`.

Agent update channels (TAL-3125): `GET` and `POST /api/settings` expose
server-owned `agent_update_channels` (`['stable', 'canary', 'main']`) and
`agent_channel_selectable` (boolean), and accept `'stable'`, `'canary'`, and
`'main'` on `agent_update_channel` and `/api/updates/*` `agent_channel` while
transparently reading and normalizing legacy `'experimental'` values as
`'main'`. `canary` resolves `canary.<YYYYMMDDTHHMMSSZ>-v<core>` tags alongside
`vX.Y.Z` (`stable`) and `origin/<default>` (`main`). When the installed Agent
provides `hermes_cli.update_channel.set_install_channel`, channel saves for
unsealed git checkouts sync `update.installs.<sha16>.channel` in root
`config.yaml` under `UpdateLock` via sidecar RPC `runtime.agent_update_channel`
(bumping `SIDECAR_RPC_VERSION` to 119), falling back cleanly on older Agents
without `update_channel`.

Config writes against Agent writers (TAL-3209): sidecar RPC `config.get`
returns a `version` token for the file it read (the Agent's
`ConfigStore.cas_version`, or a SHA-256 of the bytes on Agents before v1.0.4),
and `config.set` accepts it as `expected_version` (bumping `SIDECAR_RPC_VERSION`
to 123). `config.set` holds the Agent's `config.yaml.lock` in its lock order on
v1.0.4 and later (shim `config-write-lock` below that) and refuses a changed
file with condition `config_changed`; a lock still held after the Agent's 15 s
wait refuses with `config_locked`. `AgentConfig.update` re-reads and re-applies
its change once on `config_changed`, then surfaces the error.

Persistent reasoning effort (TAL-3247): `persistent` is in the shared effort
vocabulary (`ReasoningEffortSchema`, `VALID_REASONING_EFFORTS`) as a route-gated
level, never on the coercion ladder. Sidecar RPC `models.reasoning_efforts`
accepts an optional `base_url`, narrows levels with
`hermes_cli.reasoning_persistent.filter_persistent` when available, and returns
optional `persistent_rejection` (bumping `SIDECAR_RPC_VERSION` to 122). Chat,
profile, owner, and auxiliary reasoning writes accept `persistent` only where
the route's `supported_efforts` include it and otherwise answer 400 with the
Agent's `persistent_rejection` text (or an equivalent server fallback on older
Agents); a saved `persistent` on an incapable route resolves to `''` (provider
default). `GET /api/crons` and each job view expose server-owned
`reasoning_effort_options` for the scheduled-task editor (absent on older
servers; per-job options include any unlisted saved effort via `pickerEfforts`).
Shared examples: `contracts/fixtures/reasoning-scope.json` and
`contracts/fixtures/cron-jobs.json`.

## PR checklist

Before opening or updating a PR, verify the body against the root PR template
(`.github/PULL_REQUEST_TEMPLATE.md`) and confirm:

- The PR solves one logical problem; unrelated refactors are split out.
- UI/UX changes include before/after evidence (uploaded attachments, never
  committed files) and responsive-state coverage.
- Runtime or streaming changes name the state layer or invariant being changed
  and list the regression or manual check.
- Clients render server contract fields; a value a client computes that the
  server could send moves to the server.
- Contract-affecting PRs include `Contract Routing`; intentional contract
  changes also include `Contract Change`.
- Onboarding or setup validation used isolated `HERMES_HOME` and
  `TALARIA_WEB_STATE_DIR` unless the operator explicitly asked for real
  state.
- Docs are updated or explicitly not needed, and the change has a
  `changelog.d/TAL-<number>.json` fragment (see the root `AGENTS.md`).
- New dependencies, build tools, frameworks, or long-lived processes have an
  explicit benefit and rollback story.
- Secrets, private paths, and personal notes stay out of tracked docs.

## Setup, onboarding, and operational references

- [`TESTING.md`](../TESTING.md): test gates and manual checks.
- [`docs/onboarding.md`](onboarding.md): first-run wizard and provider setup.
- [`docs/onboarding-agent-checklist.md`](onboarding-agent-checklist.md): safety
  rules for assistant-led install, reinstall, bootstrap, provider setup, local
  model setup, Docker onboarding, and WSL onboarding.
- [`docs/docker.md`](docker.md): Docker Compose setup, common failures, and
  bind-mount migration.
- [`docs/troubleshooting.md`](troubleshooting.md): diagnostic flows for common
  failures.
- [`docs/EXTENSIONS.md`](EXTENSIONS.md): administrator-controlled extensions.

Outbound draft review extends tool result views with an `outbound_draft` locator.
It is not trusted content or authorization. `/api/session/outbound-draft` resolves
that locator against the session's actual tool result and a consented registered
producer. A transcript directive alone cannot open a draft. The initial adapter
supports only the reviewed Draft Cards store revision; unsupported or disabled
producers return `draft: null`. Native Desktop JavaScript is never executed.

The producer owns draft content and versions in its profile-local database.
Talaria's adapter checks session identity, complete raw revision and version in
one SQLite transaction before editing or approving. Its additive
`talaria_outbound_approvals` table records one approval per artifact/version;
existing producer tables remain readable by Stable. Edits clear approval, stale
or superseded actions refuse, and masked content cannot be edited or approved.
A lost write acknowledgment requires a fresh read, never an automatic write
retry. Approval records consent only; it neither sends nor submits a chat turn.
Sending remains subject to the existing Agent tool permissions and admission.

Chat readiness and runtime refusals share the optional `agent_runtime_reason`,
`agent_update_state`, `retryable`, and `restart_scheduled` fields. The server
projects typed sidecar evidence into `update_active`, `recovery_incomplete`,
`source_changed`, or `unknown`; HTTP refusals and journalled SSE errors carry the
same projection as `/api/health/agent`. Source changes require a verified revision
mismatch and do not prove that an update completed. Older responses without a
reason use neutral runtime-unavailable wording. These fields do not change
update notification history or authorize service recovery or a Web restart.

Session model switches use the profile's Agent selection guards before changing
model, context figures, workspace, or cached Agent. `POST /api/session/update`
returns HTTP 409 with `type: model_confirmation_required`, Agent `warnings`,
a display-ready `error`, and `confirm_token`. Cancel sends nothing. A confirmed
retry includes that token and the original selection; a changed session, route,
context measurement, or warning requires fresh confirmation. Successful updates
retain the ordinary session envelope. Clients without this flow retain their old
model and receive the actionable error. Global/default model setters are separate.

Chat-originated `POST /api/reasoning` effort changes include `session_id`, including
reset requests with `effort: ""`. The server checks the target's profile and canonical
writability, then stores the effort on that chat only (TAL-1647): the profile default and
other chats are unchanged. Native and other read-only chats receive HTTP 409
with `code: reasoning_unsupported`; missing chats receive 404. Neither refusal writes
anything. Explicit profile settings omit `session_id`. The independent
`display: show|hide` preference still writes only the Web display setting.

A chat's stored `reasoning_effort` is on its session row. A new chat starts with its
profile's default at creation; `null` (a chat from before TAL-1647) inherits the live
profile default; `""` is the provider default. Duplicates, forks, focused continuations,
`/background`, `/btw`, and imports of an export keep it; clear keeps it.
`GET /api/reasoning?session_id=` answers that chat's effort, coerced for the model and
provider its turns run on, and `chat.start` builds the same value. A chat Web keeps no record
of (a native chat) reads the profile default for the `model`/`provider` the client sends.

A chat's speed is its own too (TAL-1423). With `session_id`, the reasoning status also
carries `supported_speed_tiers`, the tiers the Agent's resolver offers the chat's turn
model and route, and `service_tier`, the one its turns run at: its stored pick when the
route offers it, else the profile's `model.service_tier` when the chat runs on that main
model and route, else `default`. The list is empty when the route has no faster tier, the
Agent cannot say, or the chat is read-only (an owner chat); an older server omits both
fields, and clients then hide the control. `POST /api/reasoning` with `{service_tier,
session_id}` stores that chat's pick after checking it against the chat's current route:
an unoffered tier answers 409 `speed_unsupported` and an unanswered lookup 503, both
without a write. A `service_tier` without `session_id` is 400; the profile tier is only
written by Settings › Models. The stored pick (`null` inherits) survives a model change,
so moving back to a route that offers it restores it. Duplicates, forks, focused
continuations, `/background`, `/btw` and imports keep it. `chat.start` and `chat.refine`
send the resolved tier, which replaces the profile tier in the sidecar's request
overrides; the Agent's resolver still decides what each route is sent.

`GET /api/reasoning` advertises `supports_session_scope: true` only with this guard.
Independently updated clients check that capability before chat effort/reset writes.
An absent or false flag prevents the write and requires a server update. A failed
read also prevents the write and propagates its error; clients never retry without
context. Explicit profile settings remain
available without the capability. The flag is additive and optional for old-server
decoding.

Native scheduled-chat refusals use the existing terminal `apperror` fields. Only
the recognized owner descriptor `cron_session_read_only` maps to `type` and
`code`, redacted owner `message`, and `retryable: false`. Other owner failures
retain the generic error. The sidecar brackets its initial retained-event replay
with a `replaying` snapshot flag and `replay_complete`; the server settles an idle
attachment only after that replay drains. This stream change bumps the internal
sidecar RPC protocol to 50, so mismatched server/sidecar pairs fail the handshake.
Descriptors are scoped to the session,
authority, replay epoch, execution generation and admission, and are discarded on
replacement or replay gaps. Web hides Retry when the server sends `retryable:
false`; absent fields retain older-server behavior.

Web completion audio uses optional `web_audio` instructions on the live global session feed.
The shared terminal projection supplies a stable run identity, persisted server/profile scope,
eligibility and expiry. The server filters instructions to the request's profile; initial,
history and reconnect snapshots carry none. Coalesced invalidations retain at most 32 instructions.
The browser never infers completion from text or transcript rows. Its existing bounded IndexedDB
playback claim ledger serializes attempts across tabs, including failed or muted attempts.
Settings > Notifications stores sound, volume, local quiet hours and at most one local audio file
in browser storage. Audio files are limited to 1 MiB and 10 seconds; preview requires a click.
Storage or autoplay failure stays quiet. Web audio does not change Relay/APNs policy, viewed
acknowledgements, speech preferences or background-process notification settings.

Each instruction also carries `notification` (TAL-2157): the chat's title, the start of the turn's final
answer as redacted plain text of at most 140 characters, the chat's path and its tag. The server builds it
with the same function as the completion's Web Push payload. It selects the completed run by its stream ID,
or bounds a native transcript turn by its admission prompt. When that turn has no available final answer,
the body says `Completed`. With Browser notifications on, permission
granted and the tab hidden, Web shows it through the service worker, tagged with the chat, unless this
browser holds a push subscription that delivers the same completion.

A chat's queued messages live in its session record (`message_queue`, TAL-3609). `GET /api/chat/queue` reads them,
`POST /api/chat/queue/{add,edit,move,remove}` changes them under the session lock, and each answers with the whole
queue. The session view and the session stream's `message_queue` event carry the same object. Its `revision` rises
with every change, so a client keeps the copy with the higher one. `add` takes the message's own `request_id`, and a
repeated one is the same message, waiting, sent or removed. Interrupts wait ahead of ordinary messages, in the order they came.
A chat's queue holds 1 MiB as stored; an `add` or `edit` past that answers 413 `message_queue_full`.

The server alone sends them. When a turn settles it starts the next entry with that entry's `request_id`, and the step
that admits the turn also takes the entry out of the queue, so a restart in between neither loses nor repeats it. A
turn refused before the Agent runs it puts the entry back, first. The turn has the workspace rights of whoever queued
the message, or fewer when someone with fewer edited it. When a start is refused the queue stays, `refused` names the
entry and the reason, and the server waits for a queue change, `POST /api/chat/queue/retry`, the next settled turn or a
restart. Changing an entry that was already sent answers 409 `queued_message_taken`. For a chat an Agent process owns,
`add` hands the message to that owner's queue, which `owner_attachment.admissions` shows. `contracts/fixtures/message-queue.json`
holds the shared examples. Web 1.27 and older kept this queue in the browser; Web moves what it finds there once.

Explicit prompt queues use `/api/prompt-queues` and its versioned edit/action
routes. Creating a run saves a draft; only `start` or `resume` authorizes dispatch.
The server owns target profile/project/backend fences, ordered steps, availability,
admission claims and receipts, current step, phase and permitted actions. Clients
render these fields and optimistically show their own writes with rollback.
Stale control revisions return 409; receipt-only progress preserves the control
revision so a still-permitted Pause or Cancel remains usable during admission. Pause and cancel hold successors, including when a
step is already dispatching; they do not interrupt an admitted turn.

Runs are additive private documents under `prompt-queues/`, scoped to the
creating authenticated owner and profile. A durable dispatch claim precedes the
shared chat admission. Direct steps settle from the exact run journal after
worker release. Native steps use the canonical owner submit path and its exact
admission receipt, fenced by authority epoch. A lost acknowledgement without a
receipt remains unknown across reload/restart and is never resubmitted. A later
confirmed completion after uncertainty leaves remaining steps paused for an
explicit Resume. Failed or refused steps stop the run, including when Pause
arrived during their dispatch; only Cancel keeps its phase. No schedule or recurring
execution is created. App adoption is tracked separately in TAL-1356.


## Meshy models and gallery

A `::meshy-model{task="…" path="…" title="…"}` paragraph in an assistant reply
becomes a `model` display media item with an empty `url` and an opaque
`model.ref`; its line leaves the display text. `/api/meshy/card` honours a ref
only when that exact directive is in the session's assistant text, then admits
only what the native plugin inventory lists. Clients never parse directives or
see a host path or signed asset URL.

`plugins.meshy` is a closed adapter over the Meshy plugin's native dashboard
API, admitted only at the reviewed catalog revision with matching file digests
and the profile's current consent. Its Desktop bundle never runs. Every asset is
an opaque grant bound to the signed-in owner, profile home, login generation
(a profile switch revokes it), plugin revision and task. Each byte request
rechecks consent, revision and the native listing. Local files open no-follow
under their anchor and must be regular, single-link, self-contained `.glb`
models (no `uri`, no external decoders) or images within the native size cap;
remote images come only from Meshy's asset host over https, without redirects.

`availability` names `ready`, `missing_key`, `plugin_unavailable`,
`agent_incompatible` and `unavailable`. Unknown credits and balances stay null.
Downloads are explicit, use the native writer (which never overwrites another
file), and a partial image set reports what arrived. Follow-up actions only put
the server's `draft` in a composer; nothing is sent or spent by Talaria.

The native `/active` route reports only the tasks it is asked about, so the
gallery's in-progress list holds the running tasks the adapter's own task reads
saw in that profile: at most eight, each until Meshy reports it finished or for
an hour.

## Chat code previews

Settled assistant replies can carry `_diagram_previews`, final answers can
carry `final_answer_diagram_previews`, and settled prose rows can carry
`diagram_previews`. Each item pairs a server-selected kind with the exact code
text the Markdown renderer receives. The server builds the fields from the
redacted display text. Running turns and unsupported fences have no preview
items. An App connected to an older server continues to show and copy the source.

`POST /api/render/diagram` accepts the projected kind and source when the App
opens a preview. The response is a standalone SVG or an error. SVG input must
be a single XML SVG document. The server adds the SVG namespace to a bare root.
Mermaid rendering disables links and images. Calls that omit kind still render
Mermaid for older clients. The App displays the returned SVG in WebKit image
mode with JavaScript disabled.

## Workspace Git diffs

`GET /api/git/diff` returns a `signature` on each file diff. It is the
hexadecimal SHA-256 of the UTF-8 text in `diff`, after any truncation. Binary
and other empty patches share the signature of the empty string. Compare
signatures for the same file and diff kind to detect changes to a reviewed
patch. See `contracts/fixtures/git-diff.json`.

A turn's change opens with `base`, the full commit id its activity scene ships
as `base_revision` (TAL-2637). The diff then runs from that commit to the
working tree with `kind` `base`, so a file the turn committed still shows its
change, and an untracked file shows all added. Each `file_changes` entry
carries the same diff's `additions` and `deletions`, counted when the turn
settled, and `diffable`, false when the turn has no base or the path is outside
the workspace.

## Workspace file listings

`GET /api/list` returns up to 200 workspace entries per page in server order.
When more eligible entries follow, pass the response's `next_cursor` as
`cursor` with the same session, directory and `show_hidden` value. Each page
rechecks workspace access and applies the same symlink and visibility rules.
Omitting `show_hidden` or passing `0` hides dot-prefixed entries. Set it to
`1` to include them. The signature describes the returned page. A directory
can change between requests, so refresh to see edits made while browsing.
The App requests `show_hidden=1` and reads the first page. Managed buffers
and read-only escape grants use their own listings.

## Workspace file preview kinds

`GET /api/file` classifies legacy and modern Word, Excel and PowerPoint files,
iWork files, and RTF as `preview: "document"` and returns their MIME type. When
the server extracts Office text within the existing read and archive limits, it
also returns `office_format`, `content`, and the editability fields. Web renders
those fields in the Office viewer and uses the existing binary download view
for other documents. OOXML packages above the text read limit return file
metadata without reading the package.

`preview_too_large` is true for PDF, document, audio and video previews above
26,214,400 bytes and false otherwise. The flag describes the native preview
size policy. Downloads still use the existing raw file route and its access
checks.

Transcript `DisplayMedia` items use the same native preview kinds and size limit.
`preview` is `null` when no native preview applies, including models and unknown
file types. The server uses the authorized local file size for `preview_too_large`.
An unknown size, including a remote URL, gives `false`. The existing `kind`,
HTML frame grants and download URLs retain their meanings.

## Files HTML preview

`files.read` answers an HTML file with `preview_url`,
`workspace-preview/<grant>/<basename>`. The grant signs the folder that holds
the file, resolved inside the workspace, and expires 1 to 2 hours out; the HMAC
covers the folder, so a grant names no other folder. The route needs no cookie
and serves only regular files in that folder and below: `../` paths, symlinks
that resolve outside it, and any path with a dot-prefixed segment (`.env`,
`.git/…`) answer 404. Every response carries `Referrer-Policy: no-referrer` and
the CSP `sandbox allow-scripts allow-popups; default-src 'self' 'unsafe-inline'
data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'`, so the
page loads its own folder's assets but cannot fetch, post or open an unsandboxed
popup. A page can still navigate itself to another site carrying its address;
that address unlocks only its folder, minus dotfiles, until the grant expires.

## File replacement

`files.save` and `files.officeSave` require a string `content` field. Send `""`
to clear the text. An omitted field returns 400 before any replacement.
`files.create` accepts an omitted `content` field to create an empty file.

For workspace text, `files.read` returns `lines` as the number of LF-delimited
lines. An empty file has zero lines. A final LF terminates the last line, CRLF
counts as one separator, and a lone CR stays part of the line.

Workspace text preview and replacement share a 400,000-byte limit. A read
above the limit returns HTTP 413 with `condition: "file_too_large"`, `max_bytes`
and `download_allowed: true`. The raw download rechecks access on every
request. A save above the UTF-8 limit returns the same condition and limit
before replacing the file. The editor retains the draft so it can be shortened.

Editable workspace text and DOCX reads include an opaque `revision` for the
file that was read. Echo it as `base_revision` when saving, even if the file is
refetched while a draft is open. The server compares it with the destination
immediately before replacing the file. A stale save returns HTTP 409 with
`condition: "file_revision_conflict"` and leaves the current file intact. A
successful conditional save returns the committed `revision` for subsequent
edits. The Web editor retains its draft on conflict.

Older clients can omit `base_revision` and keep the existing unconditional
workspace replacement behavior. Managed session buffers use the unconditional
semantics below and never issue a workspace revision.

## Managed session buffers

The Files list/read/save procedures accept `source: "managed"` for the fixed
Agent devkit backend. Omitting it keeps workspace behavior. Managed operations
resolve the visible session and active profile before using the existing admitted
Agent plugin host, with no workspace resolution or native path supplied by the
client. An opaque `buffer-…` identity from the list is the only read/save target.
The existing Files editor renders server metadata and read-only decisions.

`plugins.buffers` admits only an already enabled and consented devkit API, even
when its manifest has no compatible Web panel. It never loads the Desktop UI,
installs, enables, promotes, clears, or recreates missing buffers. Deleted or
unverifiable native sessions are read-only. Inventory and text are bounded to
200 buffers and 256 KiB per buffer; malformed or oversized replies fail closed.
Native paths are discarded. The API explicitly advertises
`write_semantics: "unconditional"`: this backend has no conditional revision
operation. A save can replace concurrent native edits. Unknown outcomes retain
the editor draft and reconcile by reading; they never trigger an automatic PUT
retry. Cleanup continues to belong to the plugin.

## Kanban inspection

`GET /api/kanban/boards` includes `pinned`, the active profile's ordered board
slugs with archived and missing boards omitted, even when archived boards are
requested. `POST /api/settings` with `kanban_pinned_boards` replaces that profile's
pins, deduplicated in first-occurrence order, with at most 100 valid board slugs.
Talaria stores them in the additive `kanban_pinned_boards_by_profile` settings
map. Settings responses expose only the active profile's list. The Agent's
files are unchanged. Web uses optimistic updates with rollback and reconciles
unknown outcomes through the board read before settling the display.

`GET /api/kanban/inspection` returns one profile-scoped snapshot for the Kanban
Timeline and Relationships views. An optional `board` restricts the read to that
live board; omission inspects the active profile's live boards. It never reads
another profile. The sidecar reads at most 32 boards, 500 tasks and 2,000 edges
without initializing or migrating databases. `truncated` explicitly marks an
incomplete graph. Board-qualified `key` values disambiguate task IDs.

The server applies the ordinary assignee, tenant, search and archived filters
before traversing visible dependencies, and supplies transitive `ancestors`,
`descendants`, `cycle`, `running_lineage`, task action capabilities and actual
`timing`. `running_only=1` keeps running tasks and their ancestors/descendants.
Unknown timestamps, durations and timeline positions remain null. Running task
durations use the current attempt's actual start and the snapshot's
`generated_at`; creation timestamps never become effort dates. Relationships
are dependencies across the displayed boards, not inferred task provenance.
Both layouts use the same query and existing task detail/actions. The existing
board event stream invalidates it; a visible-page refresh also covers writes on
other boards. Profile switching clears the existing Query cache and closes the
previous detail selection. The shared fixture is
`contracts/fixtures/kanban-inspection.json` at the repository root.

Every task on a board, detail, mutation reply or inspection node carries
`selected_age_seconds` and `staleness` (`none`, `warning` or `critical`). The
server selects the Agent's `started_age_seconds` for a running task and
`created_age_seconds` for any other; an older Agent's scalar age is used as
is, and a missing age is `null` and `none`. A running task warns at 600 s and
is critical at 3,600 s, a ready task warns at 3,600 s, and a blocked task warns
at 3,600 s and is critical at 86,400 s. The shared fixture is
`contracts/fixtures/kanban-task-age.json`.

Kanban requests carry an RPC-only `allowed_assignees` value derived from the
authenticated session. Owners and auth-off requests use `null`. Restricted
requests can read tasks assigned to their accessible profiles and unassigned
tasks. Restricted task writes require an allowed assignee. If a create request
omits the assignee, the server assigns it to the session’s bound or active
profile. Reassignment can send a payload-free event to invalidate scoped reads.
Manual dispatch and shared board management require owner authority.

## Model favorites

`GET /api/models` carries `favorites`, the active profile's starred
`{ provider_id, model }` pairs in starred order, and stamps `favorite` on every
entry whose `provider_id` and `bare_id` match one. `favorite_option_ids` lists
those entries' ids in starred order, which is the order the picker's Favorites
show. `null` means the profile has never saved favorites.

Each picker group also carries `icon`, which the server resolves from
`provider_id` alone with the App's registry: `asset` names
`static/brand/providers/<asset>.svg` (null for an unknown or `custom:`
provider), `initials` is the fallback, and `color` keeps the SVG's own colours. `POST /api/models/favorite` stars or unstars one model
under the settings queue, so concurrent writes for different models all
persist; a new star goes last and at most 200 are kept. `POST
/api/models/favorites/import` writes a client's list only while the stored value
is `null` and answers `imported: false` otherwise. A favorite whose model left
the catalog stays stored and marks no row until the model returns. Talaria
stores them in the additive `model_favorites_by_profile` settings map, never in
Agent files, and settings responses never expose it.

## Canonical reasoning level

`owner_attachment.reasoning_control` is one owner chat's own level, read from its owner:
the effective `reasoning_effort`, `supported_efforts`, the permitted `actions` and any pick
`deferred` to the end of the running turn. The picker displays `effort_options`, which can include
the current level when its route no longer offers it. `settable_efforts` lists individual levels the owner
allows the client to select now. Older servers omit that field. When the owner reports no level,
the entire control is absent. Set and reset use the fenced `mutate` owner action with
`operation: reasoning` and `{effort}`, null for reset, and answer the refreshed session. A
model and level chosen together are one `model` mutation with `reasoning` in its payload. The
profile's `/api/reasoning` is never the source or fallback for these chats.

## Canonical message reactions

Canonical message reactions use the closed `react` owner action on
`POST /api/chat/owner-action`. The request has only `session_id`, a positive
`row_id`, and one allowed `emoji` or null for removal. The authenticated owner
writes as `user`; sending the same emoji toggles it off. The sidecar checks the
owner's boot revision and current snapshot row before forwarding the write.
The owner resolves the current physical lineage and authorizes the mutation.
An uncertain native error or lost acknowledgement triggers readback and never a second toggle.

Each canonical message's optional `reaction_view` supplies counts, the user's
selection, permitted actions and each action's optimistic display result. Web
renders these fields with rollback on refusal. Old owners have no permitted
reaction actions, and direct chats have no reaction writer. The existing shared
viewer watch reads reaction metadata on its observation tick because the native
owner emits no reaction event. Reaction-only snapshots invalidate display data;
they cannot start or settle a turn. Detaching the last viewer releases this
readback with its existing subscription. This extends sidecar RPC version 57.

Loaded Web history reconciles reactions through bounded transcript windows in the
same Query invalidation family as the tail. Server window offsets delimit the
loaded interval; readback retains its rows and scroll position across the window cap.


## Native profile discussions

`/api/groups` advertises the running native driver's capabilities and its seatable
profiles intersected with profiles managed by this server. Unsupported, stopped
and inactive owners advertise no actions. Discussions attach to an existing
profile-bound owner; no request starts a gateway or constructs an Agent.

`/api/groups/action` accepts a closed operation union. Every existing-room write
carries the server's opaque room identity. Member approvals and Retry/Discard
also carry the current native member/task/execution generation and approval id.
The native service owns the durable room, task ledger, control receipts and
attachment custody. The Web server owns authorization, bounded display windows,
attribution, safe errors, member phases and permitted actions. Clients render
these fields through the shared transcript, composer and approval components.

The server projects each running member's redacted `tool`, epoch-seconds
`started_at`, and `stalled` flag. A running member is stalled after 120 seconds
without a frame, falling back to its start when no frame is known. Queued members
have no tool or elapsed origin. The nullable `round` carries the 1-based running
task round and the Agent's maximum, preferring the newest discussion thread with
running work. Missing native metadata stays null or false, with no guessed round.
Clients only format the elapsed duration and localize the labels. The existing
room observation poll refreshes these fields even without new log events.

`/api/groups/view` returns a server-ordered window. `before_seq` requests an older
window; returning to the latest window resumes observation. One authenticated
`/api/groups/stream` observer per owner/profile/room holds the native log cursor
while viewers exist. Snapshots replace the displayed window, so replay cannot
duplicate rows. Gaps or authority replacement rebuild a bounded snapshot. A
snapshot is sent only when the view differs from the last one sent or a viewer
joins; between snapshots the stream carries keepalive comments. The observer
keeps capabilities for 30 seconds and re-reads them when a viewer joins or a
room read fails. The last viewer releases observation without stopping native
execution.

Uploads use `/api/groups/upload`; the server classifies the declared MIME, and
the native store validates MIME, bytes and room custody. The server verifies
native upload/download digests and sizes. Downloads require the room identity,
committed event id and attachment id; no Agent path is exposed. An uncertain
write is read back, never automatically repeated. `/api/groups/receipt` reconciles
a user's send identity against the native log. An unconfirmed receipt stays
unknown. Before dispatch, `/api/groups/send-identity` resolves the caller's
occurrence id to its native event id without querying or changing an owner.
The optimistic row uses that server-issued identity to converge on a streamed
persisted row, including while the POST response is delayed. Definite refusals
restore the draft and files immediately, without reconciliation reads.

Message rows carry the native nullable `thread_id`; notices carry null. Reply is
offered only for a row with a thread while the room allows sending. The selected
thread is local composer state, displayed in the existing dismissible notice
chip. A send can include `payload.thread_id`; the server verifies it against the
room's authority-fenced log before forwarding it unchanged. Without it, the
sidecar opens a thread using the send's event id. A confirmed send, including
confirmation observed in the stream, clears the submitted reply selection. A
refusal restores the draft and files and keeps the selection. An unknown send
keeps its selection until reconciliation confirms it, without replaying it.

A room's `context` is its purpose, shared notes and routing (`everyone`, `lead` or `auto`).
It is null on a gateway without `groups.context` and for a routing this contract
does not know, so those rooms stay usable and offer no settings to overwrite. The
`context` action saves one `room.context_set` event per `event_id`. A lost response
reads the log for that event; a retry reuses the id, and the Agent returns the first
event rather than writing again. A submitted purpose or note still equal to the
masked text the server shows keeps its stored value. A `room.assignment` becomes a `lead_assigned` notice
row whose `_lead_assignment` names the lead and assignees by display name, with no
assignees when the lead took the message alone. `room.routed` becomes an
`auto_routed` notice using the same payload with a null lead and resolved assignees;
everyone and fallback decisions stay hidden. The server's `routing_modes` comes
from `driver_status.routing_modes`, retaining known choices in driver order. When
absent it offers everyone and lead. An existing auto context stays readable even
without that advertisement; clients show it selected but disabled until supported.
Saves may preserve that current mode, but cannot select an unadvertised new mode.
`room.context_set` stays hidden.

A native `message.user` whose user actor id starts with `cron:` or `cron-notice:`
is a scheduled job's post or failure notice, not the user's message. The server
projects it as an assistant row with `scheduled: true` and `author` set to the
redacted job name, falling back to the actor id without its prefix.
Multi-profile discussions require the existing server-owner authority. The
shared authentication gate protects the whole group API namespace, including
streams and file downloads, before native RPC, so a non-owner login cannot use
another managed profile through a room.
App adoption is tracked separately in TAL-1378.

## Memory compaction

`POST /api/memory/compaction/preview` accepts `section` (`memory` or `user`) and the
loaded section `revision`. The server uses `aux.complete` on `compression` with
no main-model fallback. The source and model output are bounded to 32,000 bytes
and 128 entries. Secret-bearing entries and entries containing `<protected>` or
`[protected]` are retained locally. Other entries are compacted as data. Memory
files lack per-entry history provenance, so the derived prompt always carries
`data_use: ["no_training", "zero_retention"]` through the existing auxiliary privacy
gate. Inability to enforce that policy is explicit, never a permissive fallback.

The returned source, proposed text and diff are server-owned and always redacted.
The opaque signed receipt contains no secrets and binds the profile home, source
revision, exact proposal, result revision and a 30-minute expiry. It needs no
persistent proposal store. Clients apply only `{receipt}` to
`POST /api/memory/compaction/apply`, never resubmit displayed text. The existing
mask restoration, Agent format/character check, and locked compare-and-write
protect the save. Changed source or expired/foreign receipt returns 409 and
requires a new preview. A lost acknowledgment is read back against the exact
proposed revision; neither server nor client blindly replays the write.

`contracts/fixtures/memory-compaction.json` and the generated OpenAPI document
carry the same preview/apply interface for the downstream App consumer. These
user-requested previews are distinct from the Agent's pending-write queue; both
use the shared Web proposal review presentation.

## Saved skill revisions

`GET /api/skills/revisions` is read-only. It inspects the enabled, consented,
reviewed Hermetic store without importing producer code, calling its API,
creating directories, migrating legacy data or recovering background processes.
The fixed native registration/source gate is shared with outbound draft review.
Unsupported backends and ambiguous declared skill names are unavailable.

The sidecar reads at most 64 directory entries, 32 KiB and 512 lines per revision,
and 256 KiB of provenance. It opens the profile ancestors, skill and history
files without following symlinks and validates each saved filename's hash prefix
against the full SHA-256 of its bytes. No saved revision is synthesized from
current content. Metadata includes full content hashes, the reviewed backend
revision, actual timestamps and known actors. Missing provenance stays unknown.
Revision IDs bind profile home, resolved skill identity and content; stale or
foreign selections are refused. Clients render the sidecar's ordering, current
markers, selected content and comparison. The HTTP projection redacts display
text and actors, retaining raw content hashes only as provenance.

`replay_available` is true when two saved revisions exist to compare. It only offers
the replay plan below; inspection itself never grants execution, provider use, a
judge, skill edits or tool effects. The shared synthetic fixture is
`contracts/fixtures/skill-revisions.json` at the repository root. Existing skill
content/edit/delete/toggle/linked-file endpoints retain their contracts.

## Saved-check replay

`GET /api/skills/replays/plan` is the consent summary for replaying the skill's
saved Hermetic cases against two exact revisions (`baseline`, `candidate`). The
sidecar (`skills.replay_plan`) reads the revisions through the inspection adapter
above and the cases from `hermetic/cases.jsonl` with Hermetic's update/delete
semantics; a malformed row fails closed. Each case's fixture is the recorded turn
from the session store up to its user message: recorded tool results only, the
newest 120 KB, and minimal definitions for the recorded tool names. Its ID binds
profile home, skill and the exact fixture. Cases without a recorded turn are
counted in `unavailable_cases`, never invented. At most 12 cases are planned.

Only the OpenRouter route executes: its exact HTTPS API honors a per-request
`provider.max_price`. Any other main-model provider or base URL is
`route_unsupported` before a call. The server reserves a finite budget
(`SkillReplayBudgetSchema`): 2 calls per case, 1,500 output tokens per call, each
case's prompt bound (UTF-8 bytes plus template overhead, which byte-level
tokenizers cannot undercut) and one price ceiling chosen so the sum of every
call's reservation stays within `max_cost_usd` (default $0.50, at most $5).

`POST /api/skills/replays` admits one confirmed request bound to the
authenticated owner, active profile, skill, both revisions, the exact case
fixture IDs, route and budget. The server re-plans and refuses any drift (409
`replay_drift`) before a call. `request_id` makes admission idempotent: a retry
after an uncertain acknowledgement returns the admitted job; reuse for a
different replay is 409 `replay_request_reused`. One replay runs per owner and
profile (409 `replay_busy`). Each owner and profile keeps its 20 newest finished
jobs; an older job leaves an admission receipt in `skill-replay-receipts`, so
retrying its `request_id` is 409 `replay_pruned` and never runs again.

Jobs are private documents in the `skill-replays` namespace. Runs execute in
order; each is persisted `dispatched` before `skills.replay_case` sends exactly
one request (no retry, no redirect). The sidecar re-derives the revision bytes,
fixture, prompt bound and route and refuses drift before sending. Planned tool
calls are recorded and scored with Hermetic's code checks; nothing runs a tool,
judge, skill write or background job. A provider HTTP failure is `error`; a lost
transport or sidecar failure after dispatch is `unknown` and never resent. A
reported cost, prompt or output beyond the call's reservation fails the job
(`budget_exceeded`) and skips its successors. Cancellation skips every unsent
call and keeps the dispatched call's actual outcome. A restart turns active jobs
`interrupted`: dispatched calls become `unknown`, unsent calls `skipped`.
`GET /api/skills/replays` and cancel see only the admitting owner's jobs in the
active profile; a foreign job is 404. The server projects state, per-case runs,
summaries and reported cost; clients render them. Shared fixtures are
`contracts/fixtures/skill-replay-plan.json` and `skill-replay-job.json`.

## Fallback model readiness

`GET /api/model/fallback` (TAL-2655) lists the active profile's effective fallback
chain (`fallback_providers`, then legacy `fallback_model`, deduplicated by the
Agent) in order. The sidecar's `providers.fallback_check` runs the Agent's static
`hermes fallback check` (`hermes_cli.fallback_check.run_checks(live=False)`) under
the profile's scope: it resolves each entry with the real runtime resolver and
credential predicate, holds left-core plugin installs, and sends no request. The
Agent's static path picks credentials with `CredentialPool.select`, which counts
and rotates a `round_robin` pool; for this read only, a context-scoped sidecar
guard answers `select` with the Agent's own `choose` (the same pick, never counted,
rotated or saved). The server sets `status` (`ready`, `auth`, `config`), keeps
`auth_ready` false for an unresolved entry, labels providers from the catalog,
and redacts and bounds each reason to 300 characters. `available` is always true:
App 1.27 reads a missing value as unavailable, so the server keeps sending it until
TAL-3041 removes it.
Clients render the fields as shipped; Web shows them under Settings › Models. The
live probe (`--live`) is not exposed. The shared fixture is
`contracts/fixtures/fallback-check.json`. This uses sidecar RPC version 105.

## Banked Codex usage-limit resets

A `/api/provider/quotas` row with `reset_credits: true` (TAL-2681) is an OpenAI
Codex account that can bank usage-limit resets. `GET
/api/provider/quotas/reset-credits?source=` lists that account's grants: the
sidecar's `usage.reset_credits` reads the Codex backend's
`rate-limit-reset-credits` list at the URL the Agent's `/usage reset` uses
(`agent.account_usage._codex_backend_urls`), with the pool account's own key or
the account the Agent's usage resolver picks, and keeps only the documented grant
fields. The server classifies each grant (`available`, `redeeming`, `redeemed`,
`expired` once an available grant passes `expires_at`, `unknown`), sets
`redeemable`, reads the windows it restores (`covers`) from the provider's wording,
and orders `credits` by expiry and `history` by recency. A read never redeems.

`POST /api/provider/quotas/reset-credits/redeem` spends exactly `credit_id`. The
sidecar's `usage.redeem_reset_credit` first rereads the list and sends the consume
only when that account holds the grant as available, with the caller's
`request_id` as `redeem_request_id`, so a retried attempt is answered
`already_redeemed` rather than spending again; a grant the list shows spent is
sent only to replay its attempt that way, never an unspent expired one. A lost
answer (network loss, timeout, a 5xx, or a failed sidecar call) is `unknown`
until a reread shows the grant redeemed; the server then replays that attempt
once, so the sidecar confirms it. After a confirmed or replayed reset the sidecar
runs the Agent's own `clear_codex_pool_quota_cooldowns` for that token. An
exhausted pool account, which has no windows, still shows its resets. The server allows one
redemption per account at a time (`in_progress`), then rereads the account's pool
state and usage past every cache, so the quota rows show the provider's values.
Nothing sends a chat command, touches a session or edits local counters. The
shared fixture is `contracts/fixtures/codex-reset-credits.json`. This uses sidecar
RPC version 107.

## Bot Chat teammate requests

`GET /api/session/bot-deliveries` (TAL-2684) lists the requests the requesting
profile's bot sent its local teammates that they have not settled, newest first,
for that profile's canonical Bot Chat only (its compression root or tip). The
sidecar's `gateway.bot_deliveries` resolves the canonical Bot Chat from the
profile's own home and, only for that chat, calls the native owner's read-only
`bot_delivery.list` (Agent v0.23.3), which lists the connection's own profile as
the sender. The server maps the Agent's `queued` to `queued`, `claimed` and
`working` to `running`, and `waiting_on_you` to `waiting_on_user` with
`waiting_on` (`clarify` or `approval`); failed deliveries are not listed, and the
preview is redacted like the transcript. Any other chat, another profile's Bot
Chat included, is `not_bot_chat`. An owner without the method (an older Agent) or
one Web cannot verify is `unavailable` with `agent_unsupported`; no running
gateway is `unavailable` with `gateway_stopped`. A transient owner failure is a
503, so a client keeps the last list it confirmed. Nothing writes, dismisses or
resends a delivery. Web shows the list behind a composer chip in the Bot Chat.
The shared fixture is `contracts/fixtures/bot-deliveries.json`. This uses sidecar
RPC version 108.

## Owner chats past one native frame

A canonical owner chat whose live rows exceed the native client's 8 MiB frame
opens, watches and sends (TAL-2817). Controls and their preflights attach with
the owner's lean resume, which carries fences, pending work, prompts and the
stored `message_count` but no rows. A chat view whose rows overflow one resume
shows the chat's newest stored rows and pages the older ones from the owner's
stored read, as it pages history older than an attach. This uses sidecar RPC
version 109.

## Persistent delegation settings

`GET /api/model/auxiliary` includes optional `delegation` settings. The native
Agent registry supplies configured/effective mode, availability, recovery reason,
fixed-model eligibility, registered modes and current profile names. Missing or
unavailable modes retain their saved identity and never select another backend.
Older Agents report unsupported mode editing while retaining saved route blocks.

`POST /api/model/auxiliary/delegation` selects a backend through native
`set_global_backend`, or replaces one complete `model_map` / `profile_routes`
block through the existing serialized config owner. Mode/route writes and Reset All
require the existing server-owner authority. Non-owners receive `can_edit: false`,
an empty profile registry and no named route blocks; the ordinary profile-local
fixed-model picker remains available when active. Native canonical route keys
and parsers validate saves. Read responses omit API keys and request overrides;
`original_name` preserves hidden values across renames. An omitted fallback list
keeps its native meaning, and an empty list stays explicitly empty. Profile routes
require existing native profile identities and explicit lending consent in Web.
The shared fixture is `contracts/fixtures/delegation-settings.json`.

All auxiliary writes use the existing exclusive optimistic resource owner: show
the choice immediately, roll back refusals, reconcile unknown outcomes without
replaying, and fence stale responses after a profile switch. Reset All restores
the native Default backend as well as fixed model overrides. Session overrides
and delegation execution are separate. This extends sidecar RPC version 63.

## Project chat defaults

A non-owner login may select or register a local workspace only at or below
its profile's saved workspaces, configured default or the boot default. Its
workspace cannot contain the user's home or overlap Hermes home, Web state or
`~/.ssh`, and workspace file operations recheck the stored root on each
request. All workspace file operations exclude Web state. The full rule is in
[security-model.md](security-model.md#5-filesystem).
If the boot workspace is inside Web state, configure a writable workspace
outside it via `TALARIA_WEB_DEFAULT_WORKSPACE`.
Workspace registry edits fail when the stored registry cannot be read. Listing
workspaces can still show the default, and a profile without a registry can
add its first workspace. Add, remove, rename and reorder apply to the latest
registry for that profile. A revision conflict retries the edit against the
winning value, including duplicate and missing-entry checks.

`/api/media` gives a non-owner login its profile's home, without other
profiles or Web state, and the attachment folder of the session it names, in
place of every Hermes home; the temp roots, active workspace and
`MEDIA_ALLOWED_ROOTS` stay. A public share embeds images only from its own
session's attachment folder and workspace (TAL-2205).

A project in `projects.json` can carry `workspaces`, `default_workspace`, `model`
and `model_provider` (TAL-1032). The keys are additive, so Stable reads the file;
a row from upstream with only a single `workspace` reads as that one bound default.
`GET /api/projects` returns the normalized fields plus `model_option_id`, the catalog
entry the saved pair selects, or null when it is unbound or no longer offered.

`POST /api/projects/bind` changes only the fields it names. Each workspace must pass
the same trust check as a new chat's workspace and is stored as its canonical path,
deduplicated. The default must be one of the bound workspaces; null starts new chats
in the profile default, and an empty list clears every workspace. A model needs its
provider: a bare id never selects one. A new pair must be one the catalog offers, while
re-sending the saved pair keeps a choice the catalog dropped. The whole request is
validated before the one write, so a refusal leaves the project unchanged.

`POST /api/session/new` with a visible `project_id` fills the workspace the request
omits, or one it inherited from the previous chat, with the project default, and fills
model and provider when the request names neither. The worktree preflight and the
created session read the same resolved body, resolved only when a chat is created, so a
referenced creation's retry matches its original request. A project outside the request's
active profile is a 404, even when the body names its profile, a deleted bound default refuses creation rather than starting elsewhere, and a Safe
or Ignore config chat refuses a project: its Agent-owned chat is display-only in Web. Web's project
New chat sends only the project and the user's picks. The shared fixture is
`contracts/fixtures/project-bindings.json`.

## Agent profile import

Owner-only `/api/profile/import` discovers the OS user's default `.claude`,
`.codex` and `.cursor` source directories. `/preview` accepts only an agent ID;
`/apply` accepts only an opaque receipt. `/result?receipt=…` reconciles without
running the importer. Web renders the server's dispositions and secret names.
App adoption is tracked separately in TAL-1494.

Discovery also lists `grok-bot` and `openbot`. Each `sources` row carries
`available`, `input` (`none` or `file`), `detail` (why it is unavailable) and
`export_prompt` (the message that asks a Grok Bot to write its export). A Grok
Bot preview carries the export as `export_text`, up to 4 million characters. It
travels with the request because `/api/upload` only stores into a chat session's
inbox; the receipt holds it in memory and nothing persists the document. An
export names no local folders and starts no MCP commands: skill `path` and
`mcp_servers` keys are dropped before the importer sees them, and credential-looking
keys refuse the file. The app-cache checklist is skipped because it reads live
paths. OpenBot's database and WAL are copied through held descriptors, up to 1 GiB,
because SQLite opens by path and would follow a swapped file; SQLite only ever opens
that private copy, so the source gains no files. Only the five `projection_*` tables
the importer reads, plus each agent's skill folders, reach the importer; chat history
stays behind, so ordinary app activity does not invalidate a preview. Discovery
checks the database without copying it. Routines become paused cron jobs, published under the live
store's jobs lock; a scheduler write after preview invalidates it. Neither source
registers for sync. Revisions whose reviewed manifest lacks `grok_bot.py` and
`openbot.py` report both rows unavailable.

The adapter requires an installed, enabled catalog `agent-importers` plugin at
the immutable revision the Agent's in-tree catalog pins. That revision must be
one reviewed in `sidecar/agent_importer.json`, with matching native API hashes;
each supported Agent release ships its own pin. It never installs or enables a plugin. The real owning profile must
pass the shared config-write management guard before inspection and before
publication. An unavailable policy fails closed. The server refuses imports
with a custom active config path because the native API targets the default
profile config file. `catalog_required: false` hides unrelated installation
actions on these refusals. Unavailable plugins link to the existing catalog. No OpenClaw, credential migration, overwrite mode,
provider sign-in or automatic sync scheduling is included.

Preview writes no source or profile files. Read-only home binding skips credential hydration, terminal initialization and process recovery; unsupported catalog pins refuse before importing legacy config owners. The native path-based API receives
private temporary copies of bounded, descriptor-read source and target inputs.
Symlinks, hard links, special files, overlapping trees and oversized inputs are
refused. Five-minute consent binds the profile, plugin and complete input
snapshots. Apply verifies those identities again before publishing staged native
results with descriptor-relative atomic writes. Live memory replacement holds the native persistent `.lock` inode across its final identity check and replacement, sharing exclusion with chat memory tools and `memory.write`. Lock files are excluded from snapshots and never replaced. Existing item conflicts remain
intact. Native memory backups and sync registration are preserved.

A private additive `.talaria-agent-imports/` record is synced before execution.
Retries return the recorded result; a crash cannot replay native work. Before
publication the record also saves expected output digests, allowing a lost final
acknowledgment to reconcile exact output bytes. Partial publication remains
unknown. Native exception text, contents and paths never cross the response
boundary. Only native kind/status and stripped secret names are exposed.

After publication the existing Skills/MCP reload owners refresh runtime views;
a failed reload leaves imported files saved and reports the remaining reload.
Server config/catalog caches and Web profile, memory, skill and MCP query
families invalidate. No service restarts. Stable ignores the additive record.

## Plan allowance display

The optional `plan_usage`, model `allowance`, and catalog `sections` fields extend
existing model and quota responses. Native inventory supplies plan gauges, model
usage levels, and `credits_pay`; the profile-scoped catalog owns classification
and Recommended/Other membership, including saved models outside the inventory.
An unknown tier, pending entitlement, expired window, or unknown credit balance
never becomes a promise of included usage or credit coverage. Only native
`credits_pay: true` permits coverage wording. Repeated pending reads retain labels
and recommendations within the same credential generation and mark gauges stale.
For Nous, `allowance.cost_comparison` carries the native multiplier and the ID
and name of its reference model when the current window covers that row. Older
inventory, missing or invalid comparison data, and rows outside the current
allowance omit the field. It is a relative window cost, separate from credit
coverage. The Web picker formats the number and displays the supplied name.

Direct and owner usage carry optional `plan_gauge` through metering, terminal
frames, persisted sessions, and journal replay. A complete direct snapshot, owner
payload with `calls`/`api_calls`, or terminal owner usage clears an omitted gauge;
partial owner ticks retain it. Owner snapshot reads bind stats to the same home,
authority, replay epoch, and execution generation. A replacement owner or turn
starts with no retained gauge. These additions use sidecar RPC version 66 and
remain optional for independently updated clients. They add no billing writer,
model switching, prompt retry, or failed-turn recovery policy.

## Feedback forwarding

Authenticated clients preview optional diagnostics with `GET /api/feedback/diagnostics`
and send `POST /api/feedback/submit`. The closed request, preview, success and
error shapes are defined in `packages/contracts/src/routes/settings.ts` and
`contracts/fixtures/web-feedback.json`. Clients reuse the same UUID `requestId`
and unchanged form values after an unknown outcome. The server retries transport
failures once and preserves the redacted server snapshot across retries and restarts.
Changing a form under an existing request ID returns `invalid`. App clients may submit
up to 10 projected MetricKit summaries in `client.diagnosticReports`, limited to
2 MiB of UTF-8 JSON. The server forwards them to Relay only with `includeDiagnostics` enabled. Relay requires a registered publisher for reports with diagnostic files.

The server owns the install UUID, version stamps and diagnostics. It shares the
existing publisher key and Relay transport; unregistered installs send unsigned.
Relay 429 returns `rate_limited` and `retryAfterSeconds`, disabled intake returns
`feedback_unavailable`, and unconfirmed transport or server failures return
`relay_unreachable`. Relay response details never reach the client. Local input
and Relay validation failures return `invalid`.

Diagnostics contain runtime versions, platform/architecture, registration state,
configured provider IDs and at most ten recent server errors, each capped at
300 characters. The shared redactor and path, URL, environment-assignment and
content-field removal all run before caching or truncating an error. Absolute
POSIX, Windows and quoted paths are removed regardless of their root. The complete UTF-8 text
is capped at 16 KiB. Feedback never reads transcripts or prompts. The private
`feedback` document namespace stores one bounded ledger with the install UUID,
redacted server snapshots and input hashes, never the submitted title or body.
The full JSON envelope is checked before admission writes. A principal may admit
20 fresh request IDs per hour; the ledger holds at most 1,024 receipts. Both limits
return `rate_limited` with a retry interval and allow existing IDs to reconcile.
Unknown outcomes retain the exact snapshot for up to 30 days. Confirmed sends
compact to a report-ID receipt; definitive refusals discard diagnostics and retain
a quota marker for one hour. Expired entries are removed on the next admission.
Concurrent calls for one request ID serialize through send and compaction. Submission
logs contain only the request UUID and outcome.

The `harness` toolset's `report_issue` (sidecar `server.report_issue`) files an agent's
report through the same service: kind `bug`, no attachments, and `source: "agent"` with
`agent` (`sessionId`, `agentVersion`, `model`) in the Relay payload. It counts against
the same principal limit, and its receipt also keys the session and summary, so the same
summary from the same session within an hour is `duplicate` unless the earlier report
was refused.

### Feedback attachments

`GET /api/feedback/options` publishes what clients may attach. App clients include
`client.diagnosticReports` only when this response advertises `diagnosticReportsSupported: true`.
This requires a registered Relay publisher. Attachments are
enabled only when this server is a registered Relay publisher, because Relay
accepts files only on signed reports; `acceptedTypes`, sizes, `maxVideoCount`
(zero without video) and the video length limit mirror `contracts/fixtures/feedback-attachment-limits.json`
(`FEEDBACK_ATTACHMENT_LIMITS`, kept equal by a contract test). Clients compress
and strip metadata before upload; the server never re-encodes.

`POST /api/feedback/attachments` stages one multipart `file` with its declared
`contentType`. The bytes must match the type's signature (the shared magic table
in `sessions/shares.ts`, with Relay's `ftyp` brands) and its size limit. Files live
under `<state dir>/feedback-attachments`, indexed by the `feedback/attachments`
document: a member may stage 15 files and 100 MB, the server 256 files and 1 GB,
and an unreferenced file expires after one hour.

`attachmentIds` on submit must name at most five of the member's own unexpired
files, with at most one video; anything else is `invalid` before forwarding.
Claiming checks and binds every file to the request atomically, so one file
belongs to at most one report; a claim is returned when admission refuses the
report. Admission stores the manifest (type, bytes, SHA-256) in the receipt, the
fingerprint covers the file hashes, and the files live as long as the receipt:
they are deleted once the report is sent, and a refused report keeps them for its
one-hour quota marker so a retry of the same request can still send them. The server sends the manifest with the report, then PUTs each accepted
file with its token. An unknown PUT outcome resubmits the identical report once
(Relay keeps the report and reissues tokens only for files not stored) and retries;
a second unknown outcome is `relay_unreachable`, and the client's retry with the
same request ID resumes. The result lists every attachment as `sent` or `refused`
with `tier`, `quota` or `disabled` from Relay, `invalid` for a rejected upload,
or `expired` when the upload window closed.

Auxiliary task editors preview a proposed route with
`GET /api/reasoning?auxiliary_task=<task>&model=<id>&provider=<id>`. The response's
optional `auxiliary_reasoning` uses the same task-specific option resolver and
route builder as auxiliary saves, including `none`, slot restrictions, and Auto
inheritance. An explicitly empty model with provider `auto` previews Auto;
omitting both route fields reads the current slot. `session_id` cannot accompany
`auxiliary_task`. Previewing changes no configuration, catalog preferences, or
global/chat reasoning. Its saved/effective fields describe the current slot;
options describe the proposed route. Clients without the additive field keep
capability unknown and never substitute model-level efforts or a local ladder.

## Administrator-managed Settings

`config.get` returns the user document in `config` and the Agent's effective
administrator overlay in `managed`. A null overlay means policy could not be
verified. The raw YAML remains readable, but authorization and configuration
writes refuse to proceed when policy is unavailable. `config.set` rejects changes to pinned
leaves with `config_key_managed` and preserves the user file's underlying values
when the caller resubmits an unchanged effective value.

Settings reads and saves return effective values in their regular fields. A
corresponding `managed_fields` entry with `managed: true` makes that control
read-only. A Settings save that changes a managed field receives HTTP 409 with
`condition: "config_key_managed"`.

## Agent-home restore

The root owner stages a ZIP with `POST /api/agent-backup/restore/upload`.
The upload streams into private server storage and creates a receipt. It does
not change the Agent. Confirm the receipt with `POST /api/agent-backup/restore`
and `confirmed: true`. Repeating a confirmation reads the original outcome.
Read `GET /api/agent-backup/restore` after an interrupted request. A native
result can settle an unknown receipt after a restart. The server never
replays the restore. An unknown receipt keeps custody of its recovery files
until the native worker fence confirms publication has stopped. Web
reconciles file-owned launch credentials with the restored root `.env`
before admitting new chat work. Deployment-supplied values keep precedence.
Download the owner's private pre-restore snapshot from the receipt's
`recovery_url` before staging another archive.

The sidecar expands and verifies the archive in disposable storage, takes
Hermes maintenance reservations, and writes a complete native recovery
backup before publication. Symlinked or hard-linked destinations are
refused. Ordinary files use directory-relative writes. SQLite uses Hermes
restore so existing connections converge on the same database. The worker
requires OS filesystem confinement and the Agent's native helpers. It
leaves the gateway, aliases, and Talaria Web state alone. External archive
members are refused. A profile deleted or renamed on the host is restored
under the Agent's restore context. An archived `profiles/.deleted` record of
a profile live on the host is skipped. A failure after publication begins may
be partial.

## Talk mode turns

A chat start with `voice_turn: true` is a spoken turn (TAL-801, TAL-2852). The
sidecar runs it on the profile's `auxiliary.voice_chat` model and prepends the
Agent CLI's voice instruction (reply in two or three sentences, no code blocks
or markdown) to the text it sends. The Agent stores the clean text, so the
instruction never reaches state.db or the transcript. Typed turns are unchanged.

The accepted `turn_id` identifies the spoken turn. For a Talaria-run voice
turn, the last assistant row in the terminal frame and session detail carries
`_spoken_reply` when the turn produced speakable text (TAL-2898). Web assembles
that text from the turn's own visible prose and applies the transcript's
redaction policy. A client reads the field by turn ID. If the ID or field is
absent, there is no settled reply to read aloud.

The `harness` tool `background_start` starts a self-contained task with the
chat's model, provider, reasoning effort and service tier. The server records
whether the task came from a spoken turn. A spoken task's result starts another
voice turn after the active turn, subject to the same Stop hold as Agent
wakeups. A delegation or background process a spoken turn starts is recorded
the same way, and its result is spoken too, even with background process
notifications off. Any wakeup delivered while a Talk listener is connected is a
voice turn as well. `/api/session/stream` announces it as `server_turn_started` with
`voice_turn: true`. Talk clients play that `turn_id` through the speech stream
once their microphone and player are free. Ordinary `/background` commands
settle their task records without starting a reply.

`GET /api/session/stream?session_id=…&talk=1` registers Talk presence for the
life of an authorized connection. During a silent tool call in a spoken turn,
or while a background task, delegation or background process launched from one
runs, Web asks the profile's `voice_chat`
auxiliary model, falling back to the chat's own model, for a short check-in
after 5 seconds and every 15 seconds thereafter. The latest tool started or
progress line is part of its context. Audio and new turn activity reset the silence clock. The last Talk
listener leaving suspends check-ins, and returning starts a fresh silence
window. `talk_checkin` carries `session_id`, `text`, and `work_id` only to Talk
listeners. It has no replay cursor and never enters the transcript, journal or
Agent state.db. Talk clients use their read-aloud path while it is free and
drop check-ins during user speech or a reply.

TAL-3085: when a turn's speech stream fails after its audio began, Talk
listeners receive `speech_failed` with `session_id`, `turn_id` and `condition`
(`tts_quota_exceeded`, `tts_auth_failed` or `tts_failed`), live and unreplayed
like `talk_checkin`. The speech response itself is aborted rather than ended.

A spoken turn whose whole text, lowercased with surrounding punctuation and
whitespace stripped, is one of the profile's `voice.stop_phrases` (Agent default
`["stop"]`; `[]` disables) starts nothing. The direct path answers
`{ok: true, status: "suppressed", reason: "voice_stopped", session_id}`; a
native owner applies the phrases itself and answers the same way.

Every settings read and save carries `talk`, the timing for both clients' Talk
mode: `end_of_speech_ms`, Talaria's fixed 1200 ms whatever the Agent's
`voice.silence_duration` says (TAL-2908), then the active profile's Agent `voice`
timing: `barge_in`, `barge_in_grace_ms` (`voice.barge_in_grace_seconds` × 1000)
and `barge_in_threshold_multiplier`. A missing or malformed key takes the
Agent's `VOICE_DEFAULTS` value (true, 500, 3.0). `thinking_sound` is the
`talk_thinking_sound` setting (default true), saved like any other setting and
never written to the Agent's `voice.thinking_sound` (TAL-2915).
`speech_format` (TAL-3141) is `pcm` when the profile's voice streams over an
ElevenLabs websocket, else `mp3`: the `format` Web Talk mode asks the speech
stream for. A `pcm` answer is `audio/pcm`, 24 kHz mono 16-bit little-endian
samples; the stream still answers `audio/mpeg` from a voice synthesized per
segment, and clients play whichever `Content-Type` names. The App always asks
for `pcm`. The
retired `voice_mode_button`, `voice_continuous` and `voice_silence_ms` settings
are ignored on read and dropped on the next save; `hide_composer_voice_mode`
controls the Talk mode button.

Each `partial` on `/api/transcribe/stream` carries `end_of_speech_ms` for its
text (TAL-3138): 500 when the trimmed words end with sentence punctuation, or
end in a word that is not continuation punctuation or an open connector or
filler (`and`, `to`, `the`, `um`, …), and `talk.end_of_speech_ms` otherwise.
A partial that is only one of the profile's `voice.stop_phrases` (TAL-3185)
carries 1500, or `talk.end_of_speech_ms` when that is longer, so words after
"Stop." join the same turn and only a stop phrase followed by silence ends Talk.
Talk mode on both clients ends the turn after the latest partial's value, read
every 25 ms, and keeps `talk.end_of_speech_ms` when a partial has none
(on-device or browser recognition, an older server). On Web that pause counts
from the later of the partial and the microphone's last voiced level reading,
so a recognizer that lags the speaker cannot end the turn mid-sentence; the
recording fallback ends on the same listen's activity (TAL-3163).
