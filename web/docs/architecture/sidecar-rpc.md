# Sidecar RPC (TAL-245)

RPC v125 adds `include` to `approval.respond` and to the `gateway.session` `approval` action (TAL-3324): the `index` of each of the approval's `jobs` an allow saves. Agent v1.1.0's gateway refuses an allow that omits it when the prompt lists jobs, so the server names every job when the client names none, and never sends it with a deny or for an approval without jobs. The direct chat path passes it only to an Agent whose `resolve_gateway_approval` takes it.

RPC v124 adds `mcp.package_servers` and `mcp.package_set` (TAL-2932): a profile's plugin-owned MCP servers with the enabled state and tool filter the Agent merges from `plugins.mcp_tools.<name>`, and one enabled or filter write through the Agent's `save_mcp_server_enabled` / `save_mcp_server_tools_filter`, followed by the profile's native MCP reconcile. A managed install, a pin on `plugins.mcp_tools.<name>` or any key under it, an unknown server and a malformed filter are refused with `mcp_managed`, `mcp_server_not_found` and `mcp_invalid_filter`; an Agent without the writers answers `supported: false` and refuses writes with `mcp_package_unsupported`.

RPC v118 adds `chat.plan_gauge` (TAL-3119): returns `{plan_gauge}` for idle or fresh direct chats using the resident Agent's live `gateway.session_usage.plan_gauge(agent)` when present (staying `null` when a resident Agent already completed API calls without window-plan headers) and otherwise falling back to the profile-scoped cache-only `gateway.session_usage.account_plan_gauge()` from Hermes Agent v1.0.1+. Older supported releases without `account_plan_gauge` answer `{plan_gauge: null}` cleanly.

RPC v116 adds `text.transcode_heif` (TAL-3113): transcodes ISO-BMFF HEIC/HEIF/AVIF chat uploads to PNG on the Agent interpreter using `hermes_cli.web_routers.files._transcode_heif_to_png` when available, or an equivalent Pillow + optional `pillow_heif` fallback (100 MP pre-decode cap, 2048 px long-edge downscale above 4 MP). Decodes are serialized process-wide (1 active, at most 4 in-flight; excess fails fast with `heif_transcode_busy` / HTTP 503, and queued waits abort immediately on RPC cancellation). Missing codecs, oversized canvases, and corrupt files answer `{ok: false, reason, error}` so `/api/upload` fails closed with HTTP 400 instead of storing an attachment native vision silently drops.

RPC v109 attaches without transcript rows wherever no rows are shown (TAL-2817). A chat's live rows can exceed the
native client's 8 MiB frame, which closed the connection before a send. Every `gateway.session` action except
`snapshot`, `watch` and `react` resumes with the owner's `omit_messages`: its snapshot carries `messages_omitted`, no
rows and the owner's `message_count`. `snapshot` takes `rows: false` for a fence read the same way; the server reads
its preflights so, and a view of an observation without rows reads a `snapshot`. A rows resume that loses its
connection before the call sent or showed anything is read again with the lean resume and the chat's newest stored
rows, about 4 MiB of `session.transcript` pages, marked `stored_rows`; the server projects them as it projects the
older stored rows it pages before them.

RPC v108 adds `gateway.bot_deliveries` (TAL-2684): for a profile's canonical Bot Chat, the native owner's read-only
`bot_delivery.list` through a closed row allowlist; any other session answers `not_bot_chat` without reaching an owner.

RPC v102 adds `checkpoints.undo_changed_files` (TAL-2069): the files the turns an undo removed changed, by the
Agent's own `/undo` hint over the profile's checkpoint store; an Agent without the hint answers an empty list.

RPC v101 adds the `gateway.session` actions `transcript` and `work_transcript` and the `transcripts` flag on a
snapshot and on `work_list` (TAL-2072), for owners advertising `session-transcript-v1`. Both call the owner's
`session.transcript`, a stored read that neither resumes, reads replay nor subscribes, so it is never an
`on_session_open`. `transcript` pages a chat's display rows (`order`, `cursor`, `limit` up to 500) across its compression
lineage, a compaction handoff as a `row_kind: 'compaction'` row. The server prepends the stored rows older than the
attach's first row to an owner chat's view, kept while the attach starts at the same row of the same owner; the attach
rows stay the view's recent window, since the stored read drops most tool output. `work_transcript` reads a child's
newest 200 rows under its parent, running or finished. A child the owner's roster drops as it ends stays a settled
Background Work row, from the `subagent.complete` the server observed, readable through `/api/background/result`.
Older owners refuse both unsent (`owner_transcript_unsupported`) and keep the attaching path.

RPC v100 adds `error_code` to `usage.balance` (TAL-2188): a 401 whose small JSON body names an allowlisted
`error.code` (`api_key_expired`) carries it; every other refusal, and the body itself, stays out.

RPC v99 adds optional `search` and `assignee` to `kanban.inspection` (TAL-1713): the sidecar filters
rows in SQL before the row budget, so only matches cross the RPC.

RPC v98 adds `default_toolsets` to `toolsets.catalog`, the profile's default selection whatever
`enabled_toolsets` it is read with, and a `group` (`available` or `not_available`) to each row
(TAL-2144). See "Toolset policy" in `agent-api-contract.md`.

RPC v97 removes `api_key` from `models.context_length` (TAL-1991). Inside the
profile's credential scope, the sidecar resolves the lookup's URL and key together
with the Agent's chat runtime resolver. The server's `base_url` is only a keyless
fallback when resolution is unavailable. Context-window labels use the lookup's
resolved URL; configured context-length pins are unchanged.

RPC v96 adds the `harness` toolset's `usage_read` (TAL-1973, `server.usage_read`). It takes no
argument and reads only the calling session: the tokens, cost and model `/api/session/usage`
answers, cache-read tokens, turns (the session's user messages), and the session row's context
figures (`context_used_tokens`, `context_window_tokens`, `threshold_tokens`,
`context_usage_percent`). `quota` is the session's provider's rows from the last
`/api/provider/quotas` read, as the sidebar shows them (label, used and remaining percent, reset,
level, and the source's `fetched_at`); it is null with `quota_reason` before any read or when the
provider reports no window or credits. It never reads a provider. Each figure carries the text the
agent quotes (`12,345`, `$1.23`, `42%`, `in 2h 5m`, `3m ago`); `contracts/fixtures/sidecar/usage-read.json`.

RPC v95 adds the `harness` toolset's `report_issue` (TAL-1972, `server.report_issue`). The
agent files one bug report through the service behind `/api/feedback/submit`: `summary` is
the title (at most 120 characters) and `detail` the body (at most 4000); a longer one is
`summary_too_long` or `detail_too_long` and a blank one `invalid_params`, sending nothing.
`include_diagnostics: true` attaches the redacted text `/api/feedback/diagnostics` previews.
The Relay payload adds `source: "agent"` and `agent` (`sessionId`, `agentVersion`, `model`;
`contracts/fixtures/feedback-report-agent.json`), and the Inbox ticket shows them as Source,
Session ID and Model rows. A second report with the same summary from the same session
within an hour is `duplicate` while the first was sent or its outcome is unknown. Agent
reports share the route's rate limit and carry no attachments. The result is the Relay's
`report_id`; a refusal keeps the route's error as its condition (`rate_limited` adds
`retry_after_seconds` to the error data, which `_ask` returns beside the condition).

RPC v94 adds the `harness` toolset's `terminal_open` and `terminal_read` (TAL-1974,
`server.terminal_open`, `server.terminal_read`). The sidecar first runs the Agent's own
pre-exec guard (`tools.approval.check_all_command_guards`, as its terminal tool does) on the
command: a refused one returns `approval_denied` (or `approval_pending`) and the server is
never asked. The server opens a terminal only for a session whose turns have the
`terminal` toolset (`terminal_toolset_disabled` otherwise), so `harness` adds no shell access.
`terminal_open` starts the calling
session's Web host PTY through the start path `/api/terminal/start` uses (trusted
workspace, workspace-busy refusal), 160 columns wide, and types `command` once with
Enter after the shell's startup output goes quiet (at most 3 s). It answers the
`terminal_id`, the session's `url`, the `title` (the command, else "Terminal") and the
`command`; the transcript card is `result_view.terminal`, whose Open opens and focuses
the session's terminal pane: `/api/terminal/start` with that `terminal_id` attaches to
that terminal, closed or not, instead of starting a shell, or answers 404 once it is gone.
One live terminal per session: a running one is
`limit_reached`. A command over 8192 characters is `command_too_long` and one with a tab or a
control character `invalid_command`. `terminal_read` returns the backlog the output SSE
keeps after `after_event_id`, escape sequences removed, at most `max_lines` (400 by
default and at most) with `next_event_id`, `truncated`, `running` and the shell's
`exit_code` once it exited; a read counts as watching for the idle reaper. Another
session's, a replaced or a retired terminal is `terminal_not_found`. The agent has no
input or close tool. The App's read-only terminal view (TAL-1997) reads the same slice
through `GET /api/terminal/read` (terminal gate, session lookup, 404 `terminal_not_found`)
on each `/api/terminal/output` event; when its cursor stopped inside a line, the read
restates that line in full first and sets `replaces_last_line`.

RPC v93 adds the `harness` toolset's `deliver` (TAL-1971, `server.deliver`). The agent
names one file of the session's workspace (`path`, relative or absolute inside it) and
an optional `title`; the server stores a `file` show block for it with a `delivery`
record (the file's type, size, mtime and SHA-256) and answers with the `block_id`, the
`size` and a `media` entry: the detected media kind with its inline `/api/file/raw` URL,
or kind `file` with its download URL. A path the `/api/file` rules put outside the
workspace (symlinks out of it included) is refused with `outside_workspace`, a folder
with `is_directory`, a missing file with `file_not_found` and one over 200 MB with
`file_too_large`, storing nothing. Escape grants are short-lived tokens the browser
holds, so a transcript row cannot keep one; deliver refuses a path through one. The
transcript row is the `show` block (`result_view.block`, `GET /api/show/{block_id}`):
each read compares the live file with the record and sets `delivery.changed` when it
is gone, another size or (after an mtime change) another digest.

RPC v92 adds the `harness` toolset's `notify` (TAL-1970, `server.notify`). The agent
sends a `title` (at most 80 characters), a `body` (at most 300) and a `level`, `info`
(the default) or `attention`; a longer one is refused with `title_too_long` or
`body_too_long` before anything is sent. The server counts the call against the
session's limits (5 per 10 minutes, one `attention` per minute) and otherwise answers
`rate_limited` with `retry_after_seconds`. An accepted notice goes on the session's
activity row, where every notification channel alerts once for a notice it has not
seen: Web Push sends the agent's title and body and opens `/session/<id>`, and the
Relay forwards it to the App (`agentNotices`, relay/docs/http-api.md). A row carries every
unmuted notice of the session's last 15 minutes, so two calls before a channel's pass both
alert. While a Talaria
tab is attached to the profile an `info` notice is muted and never reaches the row;
`attention` always does. Under person isolation only the owner's subscriptions get it,
and the Relay never does, as with run alerts. The result names each channel's outcome,
`sent`, `muted` or `unavailable` (no subscribed device of the session's owner, or no
live or recently finished run of the session to alert about). A child run shown on its
parent's row (`activity_parent_session_id`) alerts on the parent, whose chat `url` opens.

RPC v91 adds the `harness` toolset's `request_secret` (TAL-1969,
`server.secret_request`). The agent names an `.env` variable (`^[A-Z][A-Z0-9_]{2,63}$`
and a credential's name by the launcher's own rule, `*_KEY`, `*_TOKEN` or `*_SECRET`, outside
`HERMES_`, `TALARIA_`, `TERMINAL_` and `API_SERVER_`) and a purpose; the server
refuses a bad name with `env_name_invalid` or `env_name_reserved` before any prompt,
then queues an `agent_secret` vault prompt on the calling session and answers once the
server owner saves or declines it, the turn ends, or `timeout_seconds` (the session's
clarify timeout; 0 or less never expires) passes: `{env_name, outcome: saved | declined
| timed_out, existed_before}`. A save goes through the plugin settings secret write
(TAL-806), so a refused write leaves the `.env` and the running sidecar as they were and
the call fails with the write's reason. The value is never in the result; the tool adds
`runtime_application: applied | restart_required` after a save, `applied` once the
turn's own secret resolver returns it.

RPC v90 adds the `harness` toolset's `show` (TAL-1968, `server.show_put`). The
agent names a kind and its payload: `file {path, title?}` (a file of the
session's workspace, resolved as `/api/file` resolves it), `table {title?,
columns, rows}` (cut to 20 columns and 500 rows, with the cut reported),
`chart {title, kind: bar | line, series, unit?}` (up to 6 series of up to 200
labelled points, each value formatted by the server) or `html {title, body}`
(at most 512 KB). The server validates the payload, refuses with the failed
condition (`path_outside_workspace`, `file_not_found`, `media_unsupported`,
`html_too_large`, `payload_invalid`, `kind_unknown`) and stores nothing, or
stores one immutable `show-blocks` document and answers `{block_id, url, kind,
title, note}`. The tool collects no input. Clients read the block from
`GET /api/show/{block_id}`; an HTML block's page is served from
`/show-frame/<grant>`, an expiring grant minted per read, with `sandbox
allow-scripts` and a CSP that has no network source.

RPC v89 adds `pinned_count` to the `server.background_list` result (TAL-1531): how
many of its `tasks` are pinned.

RPC v88 adds the `harness` toolset's proposals (TAL-1967): `propose` and
`proposal_read` (`server.proposal_put`, `server.proposal_read`). `propose`
names a kind (`plugin_install`, `mcp_server`, `setting` or `cron_job`) and its
payload; the server validates it and refuses with the failed condition, writing
nothing. A plugin is previewed through the install route's sidecar call at put,
and an MCP server carries `.env` names, never values. A proposal belongs to the
calling session (another session's is `proposal_unknown`) and expires with the
session's clarify timeout, which the sidecar resolves and sends. The owner
approves or rejects it once on `/api/proposals/{id}`; approval is bound to the
reviewed `payload_hash` and applies through the route that owns the kind, and
either decision sends the session one line naming the proposal.

RPC v87 adds what the review page renders to `decision_review_read` and
`decision_review_record` results (TAL-1964): `filters.new` and `filters.pending`
(item ids in display order) and `next_item_id`, the first item with no answer,
a deferred one or one that needs review. Each item also carries `answer_version`,
which counts every save and clear of its answer and never goes back; a save's
`expected_version` is that number, so a cleared answer's version is never reused.

RPC v86 adds the default-on `harness` toolset (TAL-1963) and its decision
reviews: `decision_review_put`, `decision_review_read` and
`decision_review_record` (`server.decision_review_*`). A review belongs to the
calling session; another session's is `review_unknown`. The server validates
the items (1 to 100, 2 to 4 choices with unique values, unique ids, a
recommended choice among them, capped lengths) and refuses with the failed
condition, writing nothing. It stores one `decision-reviews` document per
review with every answer as the user saw it and the history of answers and
removed items, and serves it on `/api/decisions`. `toolsets.catalog` lists
`harness` with its own description, selected by default unless
`agent.disabled_toolsets` names it. Submitting a review sends the owning
session one line naming it, through the path `session_send` uses.

RPC v85 adds the toolset's organising tools (TAL-1170), each through the
service behind its route and answering as the route does, in the caller's
profile: `project_list`, `project_create` and `project_rename`
(`/api/projects`, `/api/projects/create`, `/api/projects/rename`);
`workspace_list`, `workspace_add` and `workspace_rename` (`/api/workspaces`,
`/api/workspaces/add` with its path validation, `/api/workspaces/rename`, a
workspace named by its path); `profile_list` (`/api/profiles`, read-only); and
`goal_get` and `goal_set` (`/api/goal` running `/goal status` or `/goal
<text>` on a session in the caller's profile, the caller included). A new goal
starts the target's kickoff turn, so `goal_set` refuses a target with more
access than the caller (`exceeds_caller`), as `session_send` does. A route's
refusal reaches the agent with the route's message (`refused`). No tool deletes
a project or workspace, or switches or creates a profile.

RPC v84 adds the toolset's `approval_respond` tool (TAL-1169,
`server.approval_respond`). It approves once or denies another session's
pending command through the service behind `/api/approval/respond`, only while
the caller's profile has `talaria.agent_approvals` on (a profile config key,
default off, shipped as the `agent_approvals` settings field); otherwise it is
refused with `agent_approvals_off` and the approval stays pending. `session`,
`always` and YOLO are never accepted. It refuses the caller's own approval
(`self_target`), another profile's session (`target_unknown`), a target with more
access than the caller (`exceeds_caller`, as `clarify_respond`), and an answered
or expired approval (`stale`). Both answer tools now also refuse a session a
native owner runs even when it has a Web document, since it runs with the
owner's access (`exceeds_caller`). The answered tool row records the answering
session: the live `tool_approval` frame carries `answered_by`, and the call's
persisted and scene fields carry `approval_answered_by`.

RPC v83 adds the toolset's pending prompt tools (TAL-1168). `pending_list`
(`server.pending_list`) answers, for each session in the caller's profile that
waits on one, its oldest approval and its oldest clarify question exactly as
`/api/approval/pending` and `/api/clarify/pending` ship them, with the prompt's
id and the queue's `pending_count`; with `session_id`, that one session (the
caller included). It covers the prompts this server holds and those of the
native-owned sessions it watches in the caller's profile; a native-owned session
with no Web document is in scope when its owner holds it in that profile. `clarify_respond` (`server.clarify_respond`) answers another
session's question through the service behind `/api/clarify/respond` and returns
its result. The caller's own question is refused (`self_target`), and an
answered or expired one with the route's stale message (`stale`). An answer
steers the target's turn, so a target with more access than the caller (YOLO, or
a toolset the caller lacks) is refused as `session_send` refuses it
(`exceeds_caller`), and so is a native-owned session with no Web document, whose
owner's access the server cannot compare. Approvals are
listed but not answered.

RPC v82 adds the toolset's session management tools (TAL-1166), each a
`server.*` method that calls the service behind a route. A target must be in the
caller's profile and may be the caller itself. `session_branch`
(`server.session_branch`, `mode: branch | duplicate`) makes a new session as
`/api/session/branch` (the whole history) or `/api/session/duplicate` does and
answers its `session_id` and `title`. `session_update` (`server.session_update`)
applies only the fields given, in order: `title` (`/api/session/rename`),
`project_id` (`/api/session/move`; null or empty leaves the project), `pinned`
and `archived` (archiving unpins), and answers the row the last route returned.
Before anything runs, every requested action is checked against the target's
wire row: `can_branch`, `can_duplicate`, `can_pin`, `can_archive`, and
`read_only` for a rename or move. A false flag refuses the whole call with
`not_permitted` and the session's read-only reason. `session_handoff`
(`server.session_handoff`) answers `/api/session/handoff-summary` without
`since`; `session_compress` (`server.session_compress`) answers
`/api/session/compress`'s `summary` without its session, and the service refuses
a streaming target with its reason. The sidecar's calls wait 150 seconds for a
handoff and 600 for a compression; `session_compress` registers that budget as its Agent
`execution_timeout`. `background_list` (`server.background_list`) answers
`/api/background/tasks` for the caller's own session. No tool deletes a session
or changes another session's toolsets or YOLO.

RPC v81 adds `history_prefix_len` to the `chat.start` result (TAL-1690): `messages`
holds only the rows after that many leading rows, which repeat the request's
`conversation_history` byte for byte. The server rebuilds the transcript from the
history it sent before anything reads it. The sidecar encodes each history row
before the turn, because the Agent shares those row objects and may edit them. The
comparison skips `_db_persisted`, the flush marker the Agent stamps on every history
row, so rebuilt rows do not carry it; nothing in Talaria reads that key. A compressed
turn, or a transcript that does not start with the history, returns whole without the
field. `context_messages` exists only on compressed turns, so it is always whole.

RPC v129 adds `current_turn_index` to the `chat.interrupt` result (TAL-3610): the index of
the running turn's prompt in `checkpoint`, as `chat.start` names it in `messages`. Absent
when the Agent can no longer name it.

RPC v128 adds the `turn_rows` frame and `chat.turn_rows` (TAL-3604): the `message_uid`s of the
state.db rows the Agent wrote for the running turn. The frame sends each id once. The call
answers under the Agent's persist lock, so it names every row committed before it. The server
keeps the frames in the run journal and never forwards them. Only the rows they name are the
turn's output; any other new state.db row is another writer's and shows at once, after the
turn's prompt.

RPC v127 adds `current_turn_output_index` to the `chat.start` result (TAL-3598). A compaction
can summarize the turn's own prompt, which leaves no `current_turn_index`; the field then holds
the index of the turn's first remaining row, counted the same way, from the message ids the
Agent issued for the turn (`session_rules.results.result_turn_start`). Settlement takes the
rows from there on as the turn's and keeps the prompt it already shows. The work the Agent
summarized comes from the run journal, not from the result.

RPC v126 adds `current_turn_index` to the `chat.start` result (TAL-3597): the index of the
turn's prompt in the whole transcript, counting the rows `history_prefix_len` dropped. It
is the Agent's own `current_turn_user_idx`, which the Agent proves by the row's identity
after every compaction and repair. Settlement takes the rows from there on as the turn's.
Without the field it takes the rows after the ones it sent, and it never compares row text:
an identical prompt or reply is a row of its own.

RPC v78 adds `redaction.policy` (TAL-1919): a fingerprint and the process-wide
plugin registry as `{ pattern, literal_prefix }` entries. It reads only the
already imported Agent registry; an Agent without that registry returns an empty
policy. The server fetches it through a ready gate after every compatible
handshake, including reconnects. After each RPC handler and before a stream
frame, the sidecar checks the native matcher identity and pushes one
`redaction.policy` notification when the rules change. The push precedes the
affected result, error, or frame. Concurrent policy reads do not consume pushes.

The server applies the additive union synchronously in its shared redactor and
invalidates its text memo on policy changes. Plugin matches are collected on
original text and the existing control/ANSI-stripped views. Learned prefixes
also use the shared bounded OSC payload/display scanner with their cached
marker/stem index. An ambiguous learned prefix masks the remaining field from
the earliest viable candidate; the scan stops after that first result. Overlaps are merged
before masking. Disjoint built-in masks retain their display; an interfering
match fully masks the enclosing built-in change interval, so a plugin cannot
remove a credential name or prefix and expose its value. Display controls never
count toward a plugin token's partial-mask length floor. Retaining learned rules across
reconnects also prevents an older concurrent snapshot from weakening a push.
Only literal rules or a literal prefix followed by one terminal character class
or wildcard can execute as JavaScript regexes. Repeat minima are capped at 256
to bound failed work per prefix candidate; grouped alternatives, suffix
constraints and other forms use prefix masking. Portable Python/JavaScript
escapes compile in Unicode mode; Python dot matching excludes LF only. Python-only syntax and
semantics (including Unicode shorthand classes and absolute anchors) use
conservative prefix masking. Proven token-only rules mask the following
non-whitespace run; rules that may consume whitespace (including inline DOTALL)
mask from their literal prefix through the remaining input. Fallback spans are
fully masked: their conservative extent cannot establish the native match
length needed to safely retain a head or tail. No per-string RPC or Agent change is needed.

RPC v67 lets the sidecar call the server (TAL-1164). It writes a request in the
`server.*` namespace on stdout with a string id `s:<n>`, and the server answers on
the sidecar's stdin; integer ids stay the server's own requests. The server
dispatches only the allowlist `SIDECAR_SERVER_METHODS` in the contracts package,
each handler calling the service function its HTTP route uses, and answers
anything else with METHOD_NOT_FOUND. It replies only to the process that asked, so
a restarted sidecar never receives a predecessor's answer. A call times out after
30 seconds unless the caller passes its own timeout; shutdown, a closed stdin or a
broken stdout fails every waiting call with `server_unavailable`. Schemas and the
recorded `server.json` fixture cover both directions; `npm run fixtures` exports
them to `sidecar/tests/fixtures/server_schemas.json` for the Python suite.

The first consumer is the opt-in `talaria` agent toolset, registered in the
Agent's tool registry once the Agent imports. It is never a profile default; the
toolsets picker turns it on for a session or profile. Its `session_list` tool
sends the calling Web session id (an agent that compression moved onto a new
Agent session id maps back through the sidecar's running turns), and the server
resolves that session's profile and answers with up to 50 of that profile's
`/api/sessions` rows, newest first, with `is_caller`, `is_streaming`,
`pending_steer_count` and `attention`. An unknown caller gets `caller_unknown`.

RPC v77 adds `config.declares_key` (TAL-1825): whether the installed Agent's
`DEFAULT_CONFIG` holds a dotted key, so the server offers a setting only on Agents
that read it. The cached chat Agent's signature also gains `compression.prepare_ahead`.
It also answers for `hosted_rooms.discussion.*` (TAL-1828), which the Agent reads by the
fields of `DiscussionLimits` with no `DEFAULT_CONFIG` entry.

RPC v76 adds `state_db.request_prompt_refresh` (TAL-1821), which records the Agent's
profile-wide prompt refresh epoch through `SessionDB.request_prompt_refresh`. The server
calls it after a SOUL.md save and after a local skill save, delete or toggle, so each
continuing session rebuilds its stored system prompt once on its next turn. MEMORY.md
and USER.md saves do not call it, because a session's memory snapshot is frozen by design.
An Agent before v0.22.6 has no refresh and answers `ok: false`, as does a profile without
a `state.db`.

RPC v75 adds `stripped_tools` and `stripped_by` to `toolsets.catalog` rows (TAL-1813);
see "Toolset policy" in `agent-api-contract.md`.

RPC v73 adds `mcp.events` (TAL-1510): the installed Agent's MCP events support,
whether `platforms.webhook.extra.public_url` is an https origin, and per server the
registered event utilities and the durable subscription records counted by state
(`active`, `refresh_overdue`, `lapsed`, `pending`, `paused`). Utilities are counted
by registered name, since the SDK drops the `events` capability. Route names,
secrets, grants and cursors stay in the sidecar. The server derives each MCP row's
`events` view from it; `PUT /api/mcp/servers/{name}` with `{events}` alone sets or
removes only that key. An Agent without `tools.mcp_tool_events` answers
`supported: false`.

RPC v72 adds `profiles.skills_stats_invalidate` (TAL-1578). The sidecar caches each
profile home's `profiles.skills_stats` count for 30 seconds; the server calls this after
its own skill save or delete so the next count walks the skill tree again.

RPC v71 adds the toolset's session tools (TAL-1165), each a `server.*` method
that calls the service behind a route. `session_new` (`server.session_new`)
creates a chat in the caller's profile as `POST /api/session/new` does with an
empty body (the profile's default model and workspace; no worktree) but with the
caller's toolsets, applies an optional title, and starts its first turn as
`/api/chat/start` does.
`session_send` (`server.session_send`) gives a running target the message as a
pending steer through `/api/chat/steer`'s path (`outcome: queued`, with its
`steer_id`) and starts a turn on an idle one (`started`); a running turn that
refuses the steer is an error, never a second turn. Work never reaches a session
with more access than the caller: a target with YOLO on (when the caller's is
off) or with a toolset outside the caller's effective set (`toolsets.catalog`)
is `exceeds_caller`, so a prompt-injected caller cannot enlist one to act
without its approvals. `session_wait`
(`server.session_wait`) waits on the target's current run through the turn
runner's worker and Stop signal, not by polling: `ended`, `not_running`,
`timeout` (`timeout_s`, default 300, at most 600) or `cancelled` when the
caller's own turn is stopped or ends first. It answers the target's activity
phase and its last assistant reply, cut to 4,000 characters (`truncated`). The
sidecar's call outlasts `timeout_s` by the usual 30 seconds, and the tool
registers that budget as its Agent `execution_timeout` so the Agent's generic
420-second tool deadline never cuts it short. `session_interrupt`
(`server.session_interrupt`) answers what `/api/chat/cancel` answers for the
target's running turn, or `cancelled: false` when none runs. Targets follow the
queue tools' rules, and a view-only subagent child is `read_only` for both
families. A route's refusal reaches the agent with its `code` as the condition
(`refused` without one).

RPC v70 adds `mcp.probe_targets` (TAL-1565). The server passes its profile's
enabled MCP servers; the sidecar renders each remote server's `url` and string
`headers` with the Agent's own `${VAR}` rules inside that profile's secret
scope, as the Agent does when it connects. The server's health probe sends those
values, keys each verdict by profile and rendered config, and never returns them:
summaries keep masking the configured headers, and a transport error that quotes
a value is scrubbed. A reference still unset after rendering, or any reference
when the sidecar is unavailable, makes the probe `unhealthy` (`unresolved in url/headers: ${VAR}`) instead of
sending the placeholder, which the endpoint would answer with HTTP 401.

RPC v69 adds `max_iterations_summary_request` to the `chat.interrupt` reply
(TAL-739), as `chat.start`'s result carries it. A Stop while the Agent generates
its max-iterations summary leaves that request at the checkpoint's tail; the
server drops it from the stopped turn's model context, so the turn keeps its
completed tool work.

RPC v68 adds the toolset's queue tools (TAL-1167), each a `server.*` method that
calls the service behind a route: `queue_list` (`server.queue_list`) returns a
target session's `is_streaming` and its detail's `pending_steers`, oldest first;
`queue_send_now` (`server.queue_send_now`) answers what
`POST /api/chat/steer/send-now` answers, with its `outcome`; and `queue_withdraw`
(`server.queue_withdraw`) answers what `POST /api/chat/steer/withdraw` answers
for reason `cancel`. The target must be in the caller's profile
(`target_unknown`, which another profile's session also gets), must not be the
caller, whose own queue drains only after its turn ends (`self_target`), and must
be writable (`read_only`, with the server's reason).

RPC v64 lets session-bound `commands.exec` emit the existing `clarify` and
`clarify_resolved` frames. The Agent's `bind_asker` and `clarify_asker` own choice
labels and private-value mapping. Commands reuse the chat clarification waiter
and callback without creating an Agent or chat turn. Each invocation has its
own prompt IDs, profile home, cancellation state and total 120-second budget.
`clarify.respond` accepts optional `profile_home`; command replies require it
alongside the exact session and prompt ID. Older Agents and commands without a
session retain their no-prompt behavior. Async handlers retain native fallback.
Session eviction, profile removal, credential changes and shutdown cancel these
waiters. Profile deletion waits for their handlers to return. The server withdraws
only the command's prompts on disconnect, error or completion and never replays
a handler after an unknown outcome. Turn cleanup preserves command-owned prompts.
The HTTP command path reuses the keyed concurrency budget, allowing two commands
per authenticated principal and two per profile. Excess requests receive 429
before dispatch. RPC admission permits at most eight commands globally, bounded
below the configured total call limit so replies and unrelated operations retain
capacity. Both budgets release on completion, error and cancellation.

RPC v61 adds `connectors.offer.status` and `connectors.offer.claim`. The Agent
owns connector guest eligibility, sightings, install-wide claim-once and backoff.
Status is noncreating. Only a profile-bound opaque guest identity leaves the
sidecar. The server retains each claimed page result in its document backend
until Not now or native ineligibility; OAuth uses the existing account/result
flow and keeps that result readable after the offer is withdrawn. Page refresh
uses the server interval, following the native due value. No client schedules
or signs in automatically. Older Agents report the offer unavailable.

RPC v59 adds `tts.synthesize` alongside STT. The profile-scoped Agent owns provider
registration, credentials, voice configuration and synthesis; its `tts.provider`
is the only engine selector, so a requested engine other than that one is refused.
Unknown names fail before the Agent's implicit Edge fallback. One request owns a temporary directory
and at most 8 MiB of MP3, WAV or FLAC audio; only MP3 parts may be concatenated.
Every synthesis exit removes temporary files. `/api/tts` keeps the spoken-text
normalizer, validation, per-client limiter and `tts_unconfigured` fallback, maps
rate percentages to speed [0.5, 2], and validates but ignores pitch. Provider errors
are logged privately and returned as a generic 502 `tts_failed`, or 503 with
`tts_quota_exceeded` or `tts_auth_failed` when the provider refuses for good
(TAL-3085). Node sends no provider request.

`GET /api/sessions/{session_id}/speech` (TAL-2853) speaks a turn's reply while it
is written, as one chunked `audio/mpeg` response. It is a session read. Without
`turn` it follows the session's live run: the run journal up to the attach point,
then the run's live frames. With `turn=<stream_id>` it reads that run's journal.
Only the transcript's reply prose is spoken: `token` text and non-echo
`interim_assistant` text, never reasoning or tool frames. A `tool` frame ends the
current text, so prose on each side of a call is spoken in order. A final
answer the provider never streamed reaches the speech stream as the `done` frame's
`speech_text` (audio tags kept; display streams strip it), and is spoken when no
`token` since the last `tool` or `interim_assistant` frame already said it
(TAL-3085). A background turn's silence marker is never spoken. The prose is
cut at sentence ends outside code fences: the first segment at the first
sentence end, later segments grouping sentences up to 250 characters. Each
segment goes through the spoken-text normalizer, then `tts.synthesize` with the
profile's `tts.provider`; an empty result is skipped. At most two segments are
in flight, and parts are written in text order. A first part other than MP3
answers `409 speech_stream_unsupported` before any audio, and clients fall back
to `/api/tts` on the finished reply. A synthesis failure before any audio answers
like `/api/tts`. A later one aborts the response, so the chunked body never ends
cleanly, logs the cause privately, and sends `speech_failed` (`{session_id,
turn_id, condition}`) to the session's Talk listeners (TAL-3085). The `/api/tts` limiter does not apply. Each principal
holds one stream per session: a newer request ends the older one and takes its
slot. A principal holds at most two streams across its sessions, so at most four
syntheses, and a request for a third session answers `429 speech_stream_limit`.
A client
disconnect, a Stop or the run's channel closing cancels pending normalizer and
synthesis calls.

When the profile speaks ElevenLabs with a model whose id starts `eleven_v3` or
`eleven_v4` (TAL-2907), the reply streams over one sidecar `tts.dialogue_stream`
instead, ElevenLabs' Text to Dialogue websocket. Every sentence goes alone, with no
250-character grouping, to `tts.dialogue_push`, one at a time in text order. The
run's end pushes `end`. With `eleven_flash_v2_5` or `eleven_turbo_v2_5` (TAL-3139)
the call opens ElevenLabs' Text to Speech websocket, and the reply goes word by word:
every complete word as soon as it is written, but never inside code, emphasis,
strikethrough or brackets (links, audio tags), and never a line's first word alone,
which may be a heading, list or quote marker. A tool call or the run's end pushes
`flush`, so words waiting for more are spoken then. Audio tags stay in the pushed
text only for models that perform them (`eleven_v3`, `eleven_v4`, `eleven_v4_turbo`).
The server pushes text as written, and the sidecar turns each push into the Agent's
read-aloud script itself, as `text.spoken` would, so no segment costs a separate
normalizer call or a `config.yaml` read: a speech stream reads the profile's config
once. ElevenLabs' MP3 chunks are
written to the response as they arrive, and its delivery carries across sentences.
TAL-3141: a `format=pcm` request asks the socket for `pcm_24000` and answers
`audio/pcm` with `X-Audio-Sample-Rate: 24000` and `X-Audio-Channels: 1`; per-segment
synthesis, its fallback included, still answers `audio/mpeg`. A voice turn's socket
opens in PCM, the format both Talk clients ask for, so an `mp3` request drops it and
opens its own.
A failure before the first chunk (refused, unreachable, rejected key, an older
sidecar) is logged privately, and the same turn is spoken per segment from its
start, unless the provider refused for good (`tts_quota_exceeded`,
`tts_auth_failed`), which answers at once. A failure after it ends the response like a synthesis failure. A Stop,
disconnect or newer request cancels the dialogue call, and the cancel closes the
socket. A request past the stream limit never opens one. `?turn=` replays use the
same path.

A voice turn (`voice_turn: true`) admitted by `chat.start` opens that socket at once
(TAL-3139), so the turn's speech request finds the TLS and websocket handshake done.
The request adopts it when it names the turn (or the turn is the session's live one)
on the same profile home and the profile still speaks over a socket; otherwise it
closes it and opens its own. An unclaimed socket closes when the turn ends (a Stop, a
failure, or a reply finished before its request), when another voice turn or speech
request for the session supersedes it, when it fails, or after 15 s. It holds one of
the principal's two speech slots and is opened only when one is free; a speech
request for another session closes other sessions' unclaimed sockets before it is
refused `429 speech_stream_limit`.

The sidecar opens the socket at `wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input`,
or for Flash and Turbo v2.5 at `/v1/text-to-speech/{voice_id}/stream-input`.
`tts.elevenlabs.wss_url` overrides the host, then `base_url` with a ws(s) scheme. It
passes the profile's `model_id` and `output_format=mp3_44100_128`, and sends the key
from the Agent's resolver as `xi-api-key` over the Agent's TLS context and
`websockets` client. Node never sees the key. The first message names the profile's
voice (`voices`, or the Agent's default voice). Each push sends `inputs` and then
`flush`, `end` sends `close_socket`, and `audio` messages become `audio` frames until
`is_final`. An `error` message fails the call as `tts_failed`, or by the refusal it
names (below). While no text arrives,
as during a tool call, the sidecar sends `keep_alive` every 10 s, inside
ElevenLabs' 20 s idle limit. After `end` it fails the call if ElevenLabs stays
silent for 60 s before `is_final`. The Text to Speech socket's first message is a
space with `generation_config.chunk_length_schedule` `[50, 90, 120, 150]`, so
ElevenLabs speaks once 50 characters wait. Each push sends its text with a trailing
space and `try_trigger_generation`, `flush` sends a space with `flush`, `end` sends
an empty text, the keep-alive is a space, and `isFinal` ends the call.
Other engines and ElevenLabs models never open a socket and refuse the call as
`tts_dialogue_unavailable`.

TAL-3085: `tts.synthesize` and `tts.dialogue_stream` read a failure's provider text
(the Agent's error, an ElevenLabs `error` message, a close reason or a refused
handshake) for the two refusals no retry fixes: a used-up quota fails the call as
`tts_quota_exceeded`, a rejected key as `tts_auth_failed`. The quota is read first,
since ElevenLabs answers it with HTTP 401 too. Those two carry a fixed message, never
the provider's payload; every other failure stays `tts_failed`.

The sidecar loads the Agent's transcription, streaming, warmup, silence filter,
and spoken-text helpers from `speech.*` on Agent v0.23.6 and later. It falls
back to the retained `tools.*` paths when those modules are absent. This works
before Agent startup installs its compatibility aliases. Provider resolution and
synthesis still use the Agent's profile configuration and native code.

Two exceptions to the Agent-only speech policy are approved. The first is the
automatic Edge voice (TAL-2262). The second is the ElevenLabs Text to Dialogue
socket above (TAL-2907), with its Text to Speech form (TAL-3139), because the Agent
has no ElevenLabs websocket. For the
Edge voice, when the profile's engine is `edge`, the sidecar picks the voice from the
spoken language. It runs the Agent's spoken-text cleaner, then votes English and
Italian stopwords (word-final accents count for Italian). French, Spanish, Portuguese
and German stopwords and letters vote too, only to veto: English or Italian needs at
least three words, two votes and a strict lead over every language. Precedence for a recognized language is a
usable `tts.edge.voices.<en|it>` (on the reviewed Edge allowlist, no unresolved
`${VAR}`), then `en-US-AvaNeural` or `it-IT-ElsaNeural`. Short, tied, mixed,
unsupported or malformed input leaves the profile untouched, so `tts.edge.voice` or
the Agent default speaks. Other engines never read the Edge settings. The voice
reaches the Agent's own `text_to_speech_tool` through a context-local wrapper around
its `_load_tts_config`, installed once; only the requesting call sees a copied
config with that voice, and an Agent that stops reading the config fails the request
as `tts_failed`. Apart from those two exceptions, synthesis, chunking, speed,
credentials and audio stay Agent-owned. The dialogue socket still reads the Agent's
config, key resolver, TLS context and `websockets` client.


`plugins.catalog` reads the native reviewed catalog/cache without loading plugins, filters and
orders it on the sidecar, and returns at most 50 rows per page. Installer-owned metadata supplies
the installed key and revision. `plugins.install` accepts a catalog name, an optional
single-use confirmation token, and an optional `grant_capabilities` boolean (only with a
confirmation token). It uses the native catalog installer staging hook to preview and
bind the profile, full catalog entry, staged bytes, requirements, capability disclosure hash
and scan. Publication remains Agent-owned with force and dependency consent
disabled, and no enable or sidecar-proxy permission is performed. Previews return
structured `capabilities` (`declared`, `supported`, `unsupported`, `hash`, `descriptions`, `can_grant`) from
`hermes_cli.plugin_capabilities.capability_disclosure`, and confirming with `grant_capabilities: true`
passes `capability_consent` to `install_catalog_entry` and records consent for the approved supported
capabilities; omitting `grant_capabilities` or passing `false` keeps the zero-grant disabled install.
Unsupported declared capabilities and changed or expired evidence are refused.
The HTTP write is owner-only and never retries an unknown outcome; clients refresh catalog and
installed rows. Older Agents without the staging boundary report the catalog unsupported.

The TypeScript server never imports Hermes Agent code. Everything that needs
Agent Python modules runs in one Web-owned sidecar process,
`python -m talaria_sidecar`, spawned on the Agent's own venv interpreter with
`PYTHONPATH=<agent dir>`. The sidecar is stdlib-only Python; it has no pip
dependencies of its own and installs nothing.

The server sets `HERMES_DISABLE_LAZY_INSTALLS=1` for the sidecar and launcher
preflight. The sidecar also sets it at package import for direct Python entry
points. Importing Agent modules cannot adopt a checkout, sync dependencies, or
re-exec through the Agent's lazy-install path, which would lose the RPC file
descriptor and the sidecar's `PYTHONPATH`. Explicit Agent updates own dependency
sync before restarting either process. Live `runtime.env` edits preserve the
opt-out as well.

RPC v19 adds `runtime.sync_dependencies`. It validates the requested checkout
against the sidecar's configured Agent directory and runs `hermes_cli.venv_sync`
in a subprocess on that sidecar's interpreter and launch environment. It remains
available when Agent imports fail or the loaded revision is stale, since those
are the states an explicit update must repair. The server owns the durable
pending-sync marker and restart ordering; it never launches Agent sync itself.
The sync supervisor holds an OS lock per launch home and checkout until its
writer exits. Its stdin pipe belongs to the sidecar: cancellation, shutdown, or
the sidecar being killed closes that pipe, so the supervisor stops the
writer's process tree and reaps the writer before releasing the lock. A concurrent repair fails
without starting another writer.

RPC v58 adds profile-scoped declared MCP cost-policy inspection. It retains the
reaction boundary introduced in v57; a v57 peer is rejected before Agent loading.

RPC v57 adds the closed `gateway.session` reaction action and safe message reaction metadata.
It retains v56's managed buffers, v55's captured commands and outbound draft review, plus v54's checkpoint read
below. Reaction-only watch snapshots invalidate display data without settling a turn; writes
use the authenticated owner and uncertain outcomes are read back.

RPC v55 adds closed `gateway.session` actions `terminal_info` and `shell_exec`.
They require a verified native owner boot revision supporting captured commands.
`terminal_info` observes the target without executing; `shell_exec` fences the
observed authority/replay identity and forwards only session id and command to
native `shell.exec`. The owner authorizes its frozen local backend and cwd,
refuses unsafe commands, strips managed secrets, and redacts before bounding
stdout/stderr to 4000/2000 characters. The captured result includes the exit code.
No transcript/admission is written, no host shell fallback exists, and unknown
acknowledgments are never retried.

RPC v54 adds the read-only `gateway.session` action `checkpoint_diff`. It calls the authenticated
owner's `rollback.session_diff` without resuming or subscribing, so compression/restart and the
frozen checkpoint/terminal policy remain owner decisions. No host checkpoint manager or native
restore is used. The optional `rollback.list` read distinguishes an empty diff from no retained
baseline. The diff and stat together must fit 4 MiB of JSON-escaped UTF-8 content. The result's
`comparison` declares native provenance, the earliest retained **project** baseline, availability,
refusal reason and native line truncation. This baseline can predate the chat, or follow its start
after pruning. It is not a per-session edit ledger. Direct workspace diffs retain their selected
checkpoint baseline. The existing rollback HTTP list adds `session_diff` for native targets;
its empty workspace field does not authorize host filesystem access. Diff reads use the same
server parser and the existing Checkpoints dialog. Native restore remains refused.

RPC v53 adds the closed `gateway.session` action `export` with `json`, `markdown`
or `html` and a server-selected `redact` policy. It calls the already-running
profile owner's read-only `session.export` once, translating Markdown to native
`md`. The owner selects its current physical transcript after reset/compression.
No resume, subscription, local session, Agent-host file or gateway launch is
created. The native request has a 25-second RPC deadline and a 30-second outer
deadline; content is capped at 4 MiB UTF-8 at both sidecar and HTTP boundaries.
The server supplies Talaria's redaction policy to the owner, which redacts before
rendering. JSON and Markdown also receive Talaria's text redaction; rendered HTML
stays intact. Talaria owns the download filename and MIME type.
Older/unavailable owners refuse export with an actionable HTTP 409; size
refusals return 413. Direct session exports retain their existing renderer.

## Pending steer delivery

`chat.steer_now` reports `reason: not_running` only when its run or Agent is
absent. A live Agent that cannot redirect between requests puts the hint back
in its pending slot. The server maps that result to `next_step` at
`POST /api/chat/steer/send-now`; `delivered`, `not_running`, `taken`, and
`failed` distinguish the other exits. Both clients render this server outcome
through their existing notices. `redirected` remains for older clients, and
new clients retain their previous boolean fallback for older servers. Remove
the boolean and its fallbacks once those supported versions all use `outcome`.

`joined: true` marks a correction the Agent took together with the one before
it, as one transcript row, so the server pairs every other correction with a row
of its own.

## Ownership

Failed Agent updates are continued by `UpdateService` in the running server.
It starts recovery at startup and after an update releases its lease, regardless
of update-check preferences and subscribes to validated sidecar reconnects.
One sequence owns its timer, cancellation signal, handshake subscription and
`runtime.agent_recovery` calls. Six failed attempts use bounded backoff. Waiting
for active Web work uses a positive delay without spending that budget. So does
a `draining` result: recorded gateway writers still finishing an acknowledged
native drain within its profile's bounded native drain budget, counted from the recorded
acknowledgement (or first observation for older custody). A drain past that
budget, an unacknowledged or cancelled drain, and every identity or
configuration refusal still spend the budget. Exhausted debt stays blocked with
the actual failure and keeps a lightweight probe. The probe's fingerprint
covers the retained receipts and their watched source and interpreter paths. It
also covers each retained gateway's `gateway.pid` stamp and stdlib presence of
its recorded processes. A change in that fingerprint, a healthy runtime
reconnect, or the update lifecycle rearms the sequence. A changed fingerprint
only triggers revalidation and never discharges debt. While a step waits out a
drain, it adopts a verified successor through the same readiness check once
the recorded writers exit; it never asks that successor to drain.
An interrupted recovery notice loses its active state at startup, then reaches
verified completion only after the coordinator checks current loaded readiness.

`runtime.agent_recovery` probes the configured checkout's native pause records
and claims, supervised companion, native repair receipts and Web dependency
intent. A recovery step takes the existing gateway action lock and native
checkout lease. It resolves the current interpreter, continues the native
recorded source repair, verifies the recorded baseline/target and source tree,
repairs owed dependencies and resumes the exact recorded services. Pending
private autostashes return to the server's existing leased local-edit restore
path before services resume. Unknown receipts and foreign or unprovable process
identities stay blocked. Recovery never selects a release or replays legacy
interruption consent.

Source repair reads the native launch-repair procedure from the receipt's
immutable baseline and uses its verified recovery closure before importing
checkout modules. This also covers a torn recovery module. Invalid receipts
remain in place. A failed source move carries recorded rollback intent, so a
partially landed target can return to its baseline without selecting a release.

After native debt is discharged, the server verifies `runtime.status` and
`runtime.ensure_current`. A changed runtime is recycled through the normal
interpreter resolver once active Web work drains. An unchanged valid runtime
stays loaded. Provider readiness caches are invalidated after verification.
The existing companion and Web repair intent remain durable until
`runtime.agent_recovery` acknowledges the exact loaded revision under the native
lease. An old or mismatched acknowledgement cannot discharge that debt.
The update status's optional `agent_recovery` projection and the shared
notification store expose running, waiting, blocked and complete recovery.
A failed step also returns `failure_reasons`: one `{subject, reason}` per
service it could not finish, beside the joined `detail` older servers read. The
notification keeps each pair once as `failure_reasons`, with a one-line
`failure_summary`, until recovery completes (TAL-2840).
Recovery does not overwrite the initiating update's result or claim that the
requested revision was installed.

| Concern | Owner |
|---|---|
| Tested Agent identity (`sidecar/agent_dependency.json`), drift guard, loaded-revision check | sidecar |
| RPC method schemas, versioning, fixtures | `@maudecode/talaria-web-contracts` (`sidecar/` schema group) |
| Spawn, restart on crash, fail-closed 503 while unavailable | server |
| WebUI-owned files (sessions, settings, journals, auth, shares, drafts) | server only |
| Agent-owned files and `state.db` writes | sidecar, through Agent modules |
| `state.db` read-only projections | server (`better-sqlite3`) |

Coupling chain, one pin per arrow:
Agent ← sidecar (`agent_dependency.json`) ← server (RPC version in the contracts
package) ← iOS app (`contracts/web-api.openapi.json`, `contracts/versions.json`).

## Transport

Newline-delimited JSON-RPC 2.0 over the sidecar's stdin/stdout. stderr is the
sidecar's log and is forwarded to the server log with a `[sidecar]` prefix.
At startup the sidecar keeps a private duplicate of fd 1 for RPC frames and
redirects both `sys.stdout` and fd 1 to stderr, so Agent code that prints
(profile deletion, pip output, warnings) can never corrupt the channel.

- Request: `{"jsonrpc":"2.0","id":<int>,"method":"<ns>.<name>","params":{...}}`
- Result: `{"jsonrpc":"2.0","id":<int>,"result":{...}}`
- Error: `{"jsonrpc":"2.0","id":<int>,"error":{"code":<int>,"message":"...","data":{...}}}`
- Stream frame (sidecar to server, for long-running calls):
  `{"jsonrpc":"2.0","method":"stream","params":{"id":<request id>,"seq":<int>,"event":"<name>","data":{...}}}`

- Server-originated notification (no id): `{"jsonrpc":"2.0","method":"<ns>.<name>","params":{...}}`
- Sidecar-originated request (string id): `{"jsonrpc":"2.0","id":"s:<n>","method":"server.<name>","params":{...}}`,
  answered on stdin by a result or error carrying the same id.
- Cancellation is a separate request: `rpc.cancel` with `{"id":<request id>}`.
  The cancelled call still completes with a result whose `status` is
  `"cancelled"`, so the server never waits on a dangling id.

`chat.start` emits its first token or reasoning delta immediately, then coalesces
consecutive deltas within 16 ms before taking usage/steer snapshots and writing a
frame. The buffer holds one type at a time, so a switch between tokens and
reasoning flushes the previous type first. The next delta after that interval,
any other event, turn exit, or the turn's 50 ms watcher (once the oldest buffered
delta is 16 ms old) flushes the buffered text in order. Each turn owns its buffer;
success, cancellation and errors flush it before the RPC response. Frame shapes
and concatenated text are unchanged; only delta boundaries move.

One line per message; every line is a complete JSON document with no embedded
newlines. Binary payloads (audio for STT, images) are base64 fields.

Error codes: the JSON-RPC reserved range for transport problems, and
application errors in `-32000..-32099`, one per error condition
(`agent_runtime_stale`, `agent_incompatible`,
`profile_fail_closed`, `credential_missing`, `interrupted`, `timeout`). The
`data.condition` string is the value the server forwards to HTTP clients.

## Lifecycle

1. Server discovers the Agent directory and venv with the same rules as today
   (`TALARIA_WEB_AGENT_DIR`, `$HERMES_HOME/hermes-agent`, sibling checkout,
   `~/hermes-agent`, `/opt/hermes`, `/usr/local/lib/hermes-agent`, then the `hermes`
   launcher on `PATH`, including unquoted `exec` wrappers). Interpreter precedence:
   `TALARIA_WEB_PYTHON`, the PM generation recorded in
   `<hermes-root>/installs/<sha256(realpath(agent))[:16]>/facts.json`, then
   `<agent>/venv` or `<agent>/.venv` when no PM selection exists. Named profiles
   share their root's records. A PM selection must resolve inside that install's
   `environments/` and contain `pyvenv.cfg` and a Python interpreter; a broken
   selection is rejected without falling back to older dependencies. An explicit
   `TALARIA_WEB_PYTHON` that differs from the PM selection still wins, with one
   launch warning; the handshake reports `agent_incompatible` when `sys.path`
   holds site-packages built for another Python version.
   Bootstrap preserves user-supplied interpreter overrides but does not export
   auto-discovered paths as overrides, so restarted workers read the current PM selection.
2. Server spawns the sidecar and sends `runtime.handshake` with
   `{rpc_version, hermes_home, state_dir}`.
3. Sidecar uses the Agent's `pm.store_first_path` when available to
   expose installed tool binaries before importing `run_agent` (no packages are
   provisioned by this PATH step), reads its own `agent_dependency.json`, and replies
   `{rpc_version, agent_revision, pinned_revision, compatible, stale, python, agent_dir, capabilities}`.
   A `rpc_version` mismatch is a fatal handshake error; the sidecar exits 3.
4. `compatible` means Agent imports succeeded; it does not mean the installed revision equals the tested pin.
   The server warns when the loaded revision differs. Agent calls remain available while the imported runtime
   is current, with individual methods checking their required capabilities and profile credential isolation.
   A failed Agent import blocks Agent methods but allows `config.get` and `config.set` after a valid RPC handshake,
   so SSO and authorized config repair remain available. `config.get` then answers `resolved: null`, and the server
   treats every `${VAR}` reference as unset. A protocol mismatch still blocks all methods.
   A stale loaded runtime blocks Agent methods with `agent_runtime_stale`.
5. On sidecar exit the server restarts it with exponential backoff (1 s, 2 s,
   4 s, capped at 30 s). Each spawn re-resolves the interpreter, so a replaced PM
   generation is picked up without a Web-worker restart. An unavailable selection
   stays unavailable and retries discovery on the same backoff schedule, including
   initial startup when a checkout exists but its interpreter is not yet available.
   Every in-flight request fails with
   `sidecar_unavailable`. Session-scoped agent caches are lost.
6. The drift guard runs inside the sidecar on every chat turn: if the Agent
   checkout revision or update markers changed since import, the call fails
   with `agent_runtime_stale` and the sidecar refuses further chat calls until
   restarted.
7. Installed plugins are watched from the server (TAL-3134): every 30 s, and at
   once after Web's own plugin install, update or switch, it stats each Agent
   home's `plugins` directory, `.install-metadata.json`, each plugin directory
   (one level into a manifest-less category such as `model-providers`, as the
   Agent's discovery reads it) and its `plugin.yaml`, `plugin.yml`,
   `plugin.json` and `__init__.py`. A change from what the
   running sidecar loaded (after a 2 s debounce) restarts the sidecar once no
   stream, run, cron job, profile operation or sidecar request is active; turns
   are never refused while it waits, and a browser terminal, which runs in Node,
   does not hold it back. The restart closes stdin so the sidecar drains as on
   shutdown (SIGKILL after 5 s) and its replacement starts at once, without the
   crash backoff. The replacement's handshake refreshes the model catalog.

Recovery admission checks fixed markers and discovered receipt presence on every
call. Each runtime caches only the native-claim and pending-autostash directory
listings and packed-ref inspection for at most one monotonic second. File and
directory metadata invalidate discovery immediately; missing paths watch their
nearest existing ancestor. A retained update-history file is parsed once per
file identity (device, inode, mode, mtime, ctime and size) and an unreadable or
malformed read is never remembered. Recovery probes and repair operations scan
uncached.
This does not add detection of dirty tracked files to the revision-drift guard.

One sidecar per server. Each admitted RPC runs on a worker thread, bounded by
the transport's call limit. Cancellation reaches an active call without taking
another slot. A session has at most one chat run at a time; command waiters have
independent invocation identities.

Provider-plugin listings retain the scoped home's manifest enable/disable gate. With
`plugins.isolation: host`, the sidecar maps enabled plugin directories through the
Agent's cached hosted-profile metadata and selects providers from its per-home
user registry. Provider ids may differ from manifest names. In-process and older
Agents retain module ownership checks, so another profile's plugins stay hidden.
Hosted ids claimed by multiple directories remain `not_loaded`, including collisions
with disabled or manifest-less plugins. Their model catalogs remain empty.
Explicit provider runtime requests use the same ownership check before Agent
resolution in the shared chat/auxiliary resolver. A foreign, disabled, ambiguous or unverifiable plugin returns
`credential_missing`; a process-wide Agent registry cannot authorize its execution
in another profile. Built-in providers and requests without a provider retain the
Agent's normal resolution.

`plugins.isolation` reads each profile's `plugins.isolation` and counts the plugin
directories under its `plugins/` without loading them; the server's `/api/plugins`
derives `plugin_isolation_advisory` from those rows.

## Method namespaces

Every method has a Zod schema for params, result, and stream events in the
contracts package (`packages/contracts/src/sidecar/namespaces.ts`). The Python
suite validates real results against the JSON Schema export of those
definitions (`sidecar/tests/fixtures/schemas.json`); `sidecar/scripts/record-fixtures.py`
records real responses into `packages/contracts/fixtures/sidecar/<namespace>.json`,
which the Vitest fixture test validates and `FakeSidecar` answers from.

Every method takes the explicit `profile_home` (or `base_home`) the server
resolved; the sidecar never reads the active-profile cookie or file. Calls run
under Hermes Agent's context-local home override (`talaria_sidecar/home.py`).
The sidecar memoizes the Agent-built secret and terminal scopes for at most 64
recently used homes. Each call checks `.env` and `config.yaml` file identities,
timestamps, sizes and modes; cache hits recheck that stamp under the cache lock,
and changed files rebuild the scopes. Secret snapshots
also track external-source values, managed credentials and launch policy inputs.
Bindings receive private copies. Uncertain file stats and raised build failures
are not memoized; terminal-policy failures retain the Agent's refusal scope. Older Agents without
the cache input APIs retain their original uncached behavior.

| Namespace | Methods | Streams |
|---|---|---|
| `rpc` | `cancel`, `methods` | |
| `runtime` | `handshake`, `status`, `ensure_current` | |
| `goals` | `get`, `command`, `snapshot`, `restore`, `evaluate` | |
| `commands` | `registry`, `exec`, `expand_prompt`, `bundles`, `bundle_resolve`, `moa_preset` | |
| `plugins` | `providers`, `list`, `settings`, `settings_save` | |
| `kanban` | `board`, `boards`, `create_board`, `update_board`, `delete_board`, `switch_board`, `task`, `create_task`, `patch_task`, `task_action`, `comment`, `link`, `unlink`, `events`, `config`, `stats`, `assignees`, `task_log`, `bulk`, `dispatch` | |
| `state_db` | `sync_usage`, `sync_title`, `delete_cli_session`, `append_message` | |
| `profiles` | `list`, `create`, `delete`, `skills_stats` | |
| `skills` | `list`, `view`, `find` | |
| `mcp` | `status`, `registry_tools`, `probe_targets`, `cost_policies` | |
| `connectors` | `available`, `catalog`, `accounts`, `remove`, `tools`, `policy.get`, `policy.set`, `connect`, `operation`, `respond` | |
| `stt` | `capability`, `transcribe` | |
| `cron` | `list`, `get`, `create`, `update`, `delete`, `pause`, `resume`, `run`, `status`, `history`, `run_detail`, `output`, `delivery_options` | `run`: `started` |
| `providers` | `auth_status`, `model_ids` | |
| `oauth` | `start`, `poll`, `cancel` | |
| `models` | `context_length`, `estimate_tokens`, `reasoning_efforts`, `speed_tiers` | |
| `aux` | `complete` | `complete`: `token` |
| `text` | `image_mode` | |
| `report_export` | `preflight`, `plan`, `export` (TAL-3242: the Agent's bundled `report_export.py` under the profile's documents interpreter, never built; the server checks `plan` before `export`) | |
| `process` | `drain`, `recover`, `requeue`, `mark_consumed`, `consumed`, `format_notification` | |
| `usage` | `account`, `pool`, `pool_providers`, `balance` | |
| `gateway` | `control`, `restart` | `control`, `restart`: `progress` |
| `chat` | `start`, `turn_rows`, `interrupt`, `steer`, `evict_agent`, `session_open`, `finalize_session` | `start`: `token`, `reasoning`, `interim_assistant`, `tool`, `tool_progress`, `tool_complete`, `approval`, `clarify`, `clarify_resolved`, `compressing`, `compression_finished`, `warning`, `status`, `context_status`, `notice`, `notice_clear`, `notices_reset`, `rate_limit_wait`, `turn_rows`; the settled transcript, usage, and terminal status come back as the result |
| `approval`, `clarify` | `approval.pending`, `approval.respond`, `approval.set_yolo`, `clarify.respond` | |
| `worktree` | `create` | |
| `checkpoints` | `list`, `diff`, `restore` | |
| `memory` | `check`, `write` | |
| `write_approval` | `pending`, `approve`, `reject` | |
| `config` | `get`, `set`, `env_write` | |

Session title calls resolve the session's model and provider through chat's
catalog repair, then pass that pair as `main_runtime` with `main_fallback: true`.
A dedicated title model takes precedence; Auto
resolves against that session runtime. If no auxiliary client answers, the
sidecar tries the session model through a disposable, tool-free Agent before
the server uses its local title summary. These calls use the sidecar's default
timeout, like commit-message generation.

Chat lifecycle diagnostics beginning with ⚠ or ❌ emit `warning` frames regardless
of their wording. Compression notices retain their existing classification, and
non-retryable errors retain `status` with `kind: terminal_error`; they also warn
when announcing a fallback. These diagnostic frames do not terminate a turn.

What stays in the server, by design: WebUI files, `config.yaml` / `.env`
policy, MCP config edits and HTTP/stdio health probes, skill file writes,
kanban query parsing and the SSE poll loop, cron cross-profile merging and
running-state display, provider catalog composition and caches, dashboard
plugin manifests, `state.db` read-only projections.

`.env` edits go through `config.env_write`, which applies them with the Agent's
own `.env` line helpers under the `<.env>.lock` its `save_env_value` /
`remove_env_value` take, so a concurrent Agent write never drops a Web-saved
key. Unlike those two it never publishes into the sidecar's `os.environ`;
`runtime.env` alone owns that. The server still reads `.env` directly.

For `cron.create` targeting another profile, the sidecar resolves that execution
profile's main model before writing to that profile's own cron store. It fills
empty caller model/provider fields with ordinary per-job pins. The Agent
scheduler binds credentials, configuration, skills and terminal policy to the
physical store home; it does not interpret Talaria's `profile` field or legacy
snapshot keys. A profile without a main model returns `cron_snapshot_failed`
before any job is created. An explicit model and provider, or a script-only
`no_agent` job, skips model resolution but still uses the execution store.

Writes whose Agent helpers read profile configuration (`cron.create`,
`cron.update`, `cron.pause`, `cron.resume` and the manual-run fire claim) run
under the store home's own `scoped_home`: a `pinned` update locks that
profile's main model and provider, `${VAR}` references expand from its secret
scope, and schedule times use its timezone. Reads keep the bare store override.

`cron.create` and `cron.update` pass a job's `timezone`, `catch_up`,
`grace_minutes` and `wrap_response` to the Agent, which validates them; a null
clears one, and `''` also clears the zone. Every supported Agent's `create_job`
takes the first three. `wrap_response` (a task's own output wrapping, ahead of
the profile's `cron.wrap_response`) is new in Agent 0.23.2: each job and
`cron.list` report `wrap_response_supported`, and an older Agent drops a null
and refuses a true or false rather than storing a key it never reads.

`cron.cancel` writes the Agent's per-attempt cancel marker in the store home's
scope, so it reaches a run whoever started it. The Agent's scheduler polls that
marker itself; `cron.run` polls it for a Web manual run, cancels through the
owner, and books `cancelled` with no output or failure notice. A script job has
no owner, so its Web run opens its own ledger row and the marker stops its
process group.

New Agent records retain the creating Web profile in additive `owner_profile`
metadata. The server uses it to keep those jobs in the creator's list and route
edit, pause, resume, delete, manual run, output, history and recent-completion
lookups to the execution store. The HTTP `owner_profile` field names the
physical store profile, and `read_only` is computed by the server. Hidden
inactive profiles and profiles outside an isolated instance are not searched.
Ambiguous managed IDs are refused rather than routed to an arbitrary store.

Changing a job's profile requires duplicating it in the new profile and deleting
the old task; editing must not create a profile/store mismatch. Clearing the
stored profile override keeps the physical execution home, which the server
reports explicitly. Context references must resolve in that same home. Existing
records are not migrated automatically. Legacy jobs without creator metadata
remain available to their store profile; a legacy execution/store mismatch must
be recreated before Web can manually run or resume it. Pause and delete remain
available. The Agent's existing scheduled records are unchanged until the user
recreates them.

Manual agent-backed runs on Agents with canonical cron ownership allocate the
Agent execution-ledger identity before spawning their submitter. Cancellation,
timeout and fire-claim loss share a multiprocessing cancellation event. The
submitter passes that event and identity to `run_job`; a cancellation ACK is
never treated as terminal proof. A lost submitter uses `cron.recover` with the
original job/request identity, then only `cron.cancel` and `cron.status` with
that admission's receipt. Recovery observes a ready gateway and never starts one.

The additive `cron/manual_runs/<job-id>.json` record preserves cancellation
intent and bookkeeping ownership. A runnable schedule is paused before dispatch
so a crashed sidecar cannot let its expiring claim start another run. Only that
exact pause is lifted after settlement; operator pauses and successor claims
are never overwritten. Unverified outcomes retain the record, pause and running
projection and return `cron_execution_unverified`, rather than reporting a
cancelled task. An explicit sidecar `cron.run` for a retained record reconciles
that execution and never submits a replacement. An unknown owner admission
requires owner-side recovery before it can settle.

Resume, edits and deletion share the manual-run lock and reject retained
executions, so schedule controls cannot remove the recovery barrier. Recovery
loads its persisted job snapshot even if another Agent process removed the job.
It also recovers a missing pause receipt from the execution-specific pause
reason, including a crash between the schedule write and the receipt write.
The live `cron.status` registry contains only active calls, so a retained
obligation cannot block Web's retry preflight. List/get project retained job
snapshots when the Agent record was removed, preserving profile ownership and
the existing Web lookup path without recreating the scheduled job.
The internal `recovery_only` flag excludes retained snapshots from new task
context choices and validation. The server strips it from public job views.

The Agent's output/delivery and owner-fenced bookkeeping helpers own the
terminal tail. Before those side effects, Web persists an at-most-once barrier
and retires the Agent's generic orphan journal, preventing two recovery paths
from replaying it. An interrupted tail without a durable completion receipt
stays unverified for operator reconciliation; it never repeats delivery or
bookkeeping. Older Agents and script-only jobs retain process-group stopping.

Chat turns use the Agent's in-process callback model inside the sidecar:
`AIAgent` is constructed with signature-gated
kwargs, callbacks translate to stream frames, `interrupt()` is `chat.interrupt`,
approvals and clarify prompts raised by tools block inside the sidecar until
the server answers with `approval.respond` / `clarify.respond`, and the
per-session agent cache lives in the sidecar. An agent that leaves the cache
(LRU trim, a model or credential change, `chat.evict_agent`, shutdown or stdin
close) ends its memory session with its transcript and releases its LLM clients
under its profile, once no turn still holds it. Shutdown stops running turns
and waits up to 4 s for those releases.

`approval.respond` delivers the answer to the selected request, or to the oldest
one when no ID is supplied, and grants nothing itself. The Agent's waiting gate
decides what the answer grants and saves it: a prompt that offers neither
session nor always runs once whatever the choice, a refused answer leaves no
rule, and a permanent grant is merged into the active profile's
`command_allowlist` without restoring an entry the operator revoked. Disk writes
are best effort: a failed save leaves the explicit grant in memory, and a later
successful save includes it.

Clear and delete call `chat.finalize_session` with the owning `profile_home`,
`session_id`, and `reason` (`clear` or `delete`). Clear finalizes before removing
the transcript. Delete finalizes only after the local session deletion commits,
so Agent refusals and failed share, relay, or storage cleanup do not close a
conversation that remains present. Repeated deletes skip finalization.
It runs the Agent's `finalize_session` with platform `webui` under that profile,
waiting at most 10 seconds. Missing lifecycle helpers, failed hooks, and timeouts
return no messages and never prevent the requested boundary. A timed-out worker
keeps its own profile scope until it finishes; profile deletion waits for it as
it does for memory releases. Cache eviction alone does not finalize a session.
Clear persists returned text as `local_notice` rows with `_notice_kind:
session_finalize`; the shared model-history sanitizer excludes these rows,
including after reload, duplicate, or branch. Delete discards the text.
Read-only and subagent sessions retain their existing mutation refusals.

Agent v0.21.6 clarify callbacks receive a normalized question list. The sidecar
emits it in the existing batch frame, and the server returns a validated keyed
answer envelope. The callback returns `answers` and `outcome` to the Agent:
`submitted`, `cancelled`, or `timed_out`. Cancellation and timeout contain no
fabricated answer. The two older supported Agent releases retain their legacy
callback and result shapes until the support window drops them.

The Agent's password-manager prompts (master password, a login to save, a
one-time code) are per-thread callbacks the sidecar binds on the turn's thread,
with the session an unlock belongs to, and clears when the turn ends. The
unlock prompt binds that session again on the thread that calls it, since the
Agent copies the callbacks, not the session, onto its tool workers. Each
parks like a clarify prompt with a `vault_*` `kind` and the Agent's own timeout
(120 s to unlock, 180 s otherwise); an empty `clarify.respond` answer is its
decline. Ending a session (`chat.evict_agent` with `clear_session`) locks the
password managers that session unlocked. A turn that outlives its session's end
releases them again when it finishes, so an unlock answered after the end
does not stay open. The server also locks them once the session sat
30 minutes after its last turn settled (`chat.release_vault`, TAL-3286), the
idle lock the Agent itself dropped in v1.0.8; a new turn restarts that wait,
and a session whose turn is running keeps its unlocks.

Each turn agent holds a reference to its profile's `state.db` from the Agent's
shared-handle registry (released with the agent), keyed by the Web session id,
so the Agent writes each turn's rows there like any other surface. A new agent
for a session the Agent already rotated by compression starts on the live
compression tip with the server's history. The server records the session's
compression lineage (`state_db_lineage`) when a turn settles. It reads
state.db rows across that lineage and covers the rows the continuation
restated at rotation. Deleting the session deletes the whole lineage, tip
first. A `/btw` side question
(`ephemeral: true`) gets no handle, so its throwaway session never reaches
`state.db`.

A spoken turn (`voice_turn: true`, sent by the App for a voice note) sets the
Agent's `_voice_turn_pending` mark, and every other turn clears it. The Agent
then runs that one turn on the profile's `auxiliary.voice_chat` slot and
records its usage under `voice_chat`; with no slot configured it stays on the
main model. Agents without `agent.voice_turn_route` are left untouched.

Manual `/compress` is `chat.compress`: a throwaway `AIAgent` runs the Agent's
shared `compress_now` core over the history the server sends and returns the
compressed messages and summary without persisting anything. The server
re-checks the session under its lock (a stream that started or a transcript
that changed during the call is a 409) before it installs the result as the
model context, so the browser job and the iOS route share one worker. The
Agent's context-engine notification is two-phase: a compressed result carries a
`commit_token`, and the server answers `chat.compress_finalize` with whether it
installed the result (an unanswered token is discarded after ten minutes).

The same job compacts an over-threshold session before its next turn (TAL-1005).
`chat.start`'s `context` reports `next_turn_threshold_tokens`, the threshold the
next turn runs under: the primary runtime's when a fallback ran this turn, since
the Agent restores the primary at the next turn's start. A turn that settles with
its context at or above that threshold starts the job in the background. A new
turn joins a running job, or starts one when the session is over the threshold
and the turn keeps the same model, and waits on it before it reads its history.
Its stream shows `compressing` meanwhile. A Stop during that wait ends only the
turn; the job keeps running, and the next send joins it. The commit accepts the
rows waiting turns added meanwhile (their prompts and Stops) and keeps them after
the compressed context. A failed, `lock_skipped`, or `nothing_to_do` job leaves
the turn to the Agent's own preflight compression.

An idle session also compacts ahead of its next turn (TAL-1284). On each
maintenance tick (the hygiene ticker, every minute) the server reads the session
index for unarchived sessions with no turn or prompt whose last message is at
least 300 seconds old. Only those read their metadata, and the session qualifies
when its context (the post-compression estimate, else the last prompt) is at
least 95% of the next turn's threshold. Opening or polling a chat does not move
that clock. One idle job runs across the server at a time; it is the same
joinable job, so a turn sent meanwhile joins it, and a turn admitted before it
prevents it. Each index generation (last message, context figures, model,
profile) is tried once whatever the outcome, so a failure, `lock_skipped` or
`nothing_to_do` waits for a new turn, estimate or model. An archive or profile
deletion before the commit drops the result, finalized as uncommitted. Unarchiving
forgets any earlier try, so the session is eligible again. Like every automatic job, it leaves the list order alone.

Provider sign-in is `oauth.*` (TAL-398). `oauth.start` runs the Agent's own
device-code request for Nous Portal, OpenAI Codex, xAI, or MiniMax under the
profile home and returns the code to show. A sidecar thread waits for the
approval and saves the credential with the Agent's auth-store helpers under that
home. A flow belongs to the home that started it. After a cancel or an expiry,
nothing is saved, and a new start for the same home and provider supersedes the
pending one. Flows live only in the sidecar process.

Background processes survive a sidecar restart through the Agent's
`processes.json` checkpoint (TAL-533). The Agent owns the process registry and
each home's checkpoint. The registry is process-global, and a spawn rewrites
the active home's checkpoint from it. So the server's completion drain calls
`process.recover` with its base home once per sidecar handshake, before its
first `process.drain`, and retries it on every pass until it succeeds, logging
the failure once per sidecar. The sidecar enters the base home and every
`profiles/*` home under it, and entering a home's scope (`scoped_home`) runs
`process_registry.recover_from_checkpoint()` there until it succeeds once per
sidecar process, so a home first used later is still recovered before any call
in it can spawn. Recovery fails closed: when it raises, or the checkpoint is
unreadable or not a JSON list (which the Agent would read as empty), the call
that entered the home fails, and so does every later call in that home until a
retry succeeds. No call can spawn and overwrite a checkpoint the Agent could
not re- adopt. `process.recover` still tries every home and then reports the
failures. The sidecar and the server each log a lasting failure once. Recovery
adopts only a live PID whose recorded start time still matches, and it restores
the `session_key` (the WebUI session id) that the server routes completions and
Background rows by, so no server index is rebuilt. An adopted process has no
reader thread: `process.drain` probes it on every pass, so a process in a
profile nobody has used since the restart still reports its exit. That
completion has an unknown exit code and no output history. The Agent writes
its best-effort completion receipt under the home that adopted the process,
even when another profile drains the global queue. A process that
exited while no sidecar was running is not adopted and reports nothing.
The server drains every second while passes route events. Each pass that routes
nothing doubles the delay, up to 10 s. A turn start or a tool call that starts
background work drains on the next tick and resets the delay (TAL-1395).

Durable async-delegation results use a separate replay path (TAL-780). Before
popping events, `process.drain` calls the Agent's `restore_completions()` when
available, which restores the launch ledger once. The Agent's recovery and expiry
run only in the ledgers this sidecar owns, the launch home and the drain's own
profile home (TAL-2256): under `scoped_home` it restores a named owned ledger once
and calls the Agent's throttled orphan sweep. Every other profile's ledger belongs
to whatever process runs that profile, so it is only read: pending results with a
WebUI origin, within the Agent's replay cap, not under a live claim and whose
owner process is gone are offered once, stamped `restored` and with their
`ledger_profile_home`. Nothing there is recovered, dropped or created; an unknown
owner liveness leaves the row to its owner. The read-only offer shares the
Agent's offer set, so a later Agent replay of that home does not offer it again.
The server admits such an event only for a session whose owning home is that
ledger's home, where it claims it. `process.recover` supplies the base home; each drain
re-enumerates its contained named profiles so inactive and newly created profiles
are covered even though the server drains only one global queue. A failed named
replay or read is retried without blocking the other homes or live queued events. Older
Agents keep their existing import-time replay. Restored events retain their
session ownership, and delivery still uses the Agent's claim/complete/release
ledger calls; the server requeues events it cannot route to their owner.

A subagent's own process notices (TAL-933) reach the parent session only when
the session's profile sets `delegation.surface_child_process_notifications:
true`, as in the Agent's CLI, gateway and TUI. `process.drain` marks each such
event `child_process` with the Agent's `is_child_process_notification` (the same
rule inline on Agents before 0.21.7); the server reads the owning profile's
config and otherwise drops the event without a wakeup. It does not mark the
exit consumed, so an exit nobody read still reaches the parent through the
child's `unread_completions`. Async delegation results are never child notices.

## Process heartbeat progress

Process heartbeat events are progress. The server keeps their receipt running with the latest
output and wakes the owning session with the Agent's `process.format_notification` text, deferred
while a turn is active. Each heartbeat has its own delivery identity and consumes no process exit.
Heartbeat-only prompts persist with `display_kind: hidden`; clients receive `_display: hidden`.
Meaningful agent replies and batches containing completions remain visible. Heartbeats emit neither
`bg_task_complete` nor `process_complete`. Agents without heartbeat support return empty formatter text.

## Deliberate archive notification

RPC v49 extends `chat.finalize_session` with `reason=archive` and optional `lineage` IDs.
Unlike clear/delete finalization, this branch only calls the installed Agent's
`emit_session_deleted` with `reason=archive`, the logical primary ID and the persisted
local conversation lineage. The emitter receives a path-only database identity for the
owning profile; notification never opens or writes `state.db`, closes the session or
clears approvals. Agents without the emitter do nothing.

The server dispatches once under the shared archive mutation lock, after an unarchived
to archived local save commits. Same-state requests, unarchive and cleanup do not dispatch.
The transition uses persisted before/after archive metadata; a refused save reports a conflict
without notifying. Delivery is best effort, with no retry after a committed archive. Archive
RPC replies acknowledge worker scheduling immediately, so bulk actions do not serialize slow
plugin callbacks. Archive work shares at most four daemon workers and a queue of 256 pending
callbacks. Queued and running items use the existing release roster to retain profile custody
until completion; profile deletion and shutdown fence new admission. A full queue drops the new
best-effort notification with a payload-free warning, without undoing or retrying the archive.
Archive callback diagnostics expose one payload-free warning instead of raw exceptions.

## Versioning

`rpc_version` is an integer in the contracts package
(`SIDECAR_RPC_VERSION`). Any change to a method's params, result, or stream
frames bumps it. The sidecar refuses to start on a mismatch. Both the fake
sidecar and the real one are tested against the same fixtures, so a drift
between them is a failing test, not a runtime surprise.

RPC v118 adds `output_format` to `tts.dialogue_stream` (TAL-3141): `pcm_24000` asks
ElevenLabs for 16-bit signed little-endian mono PCM at 24 kHz instead of the default
`mp3_44100_128`, and the `audio` frames carry it as they arrive. Any other value is
refused as invalid params.

RPC v117 adds `flush` to `tts.dialogue_push`, which now takes the reply as written
and speaks the Agent's read-aloud script of it, and lets `tts.dialogue_stream` open
ElevenLabs' Text to Speech socket for Flash and Turbo v2.5 (TAL-3139).

RPC v116 adds `chat.prompt_policy` (TAL-3130): whether a plugin or consented
shell hook in the profile handles `pre_llm_call`. The server names a new chat
from the sent message before the turn only when none does, since such a hook can
withhold the prompt from every model.

RPC v114 drops `supported` from `plugins.idle_tasks`, `available` from
`providers.fallback_check` and `inherit_credentials` from `profiles.list`; every
supported Agent has them (TAL-2967).

RPC v113 adds `tts.dialogue_stream` and `tts.dialogue_push` (TAL-2907).
`tts.dialogue_stream` opens the profile's ElevenLabs Text to Dialogue socket. It
emits `ready` with a `stream_id`, then `audio` frames with base64 MP3, and returns
`audio_chunks` once ElevenLabs finishes. `tts.dialogue_push` speaks one text on the
stream, or ends it with `end`. A push to a finished or unknown stream fails as
`tts_dialogue_closed`.

RPC v112 adds `tts.voice` and `tts.voices` (TAL-2854). `tts.voice` reports the
profile's speech engine, the engines it can use with the Agent's labels, the
`.env` name its key is saved under and whether the Agent resolves that key (never
the key), and ElevenLabs' voice and model. `tts.voices` returns one page of
ElevenLabs voices through the Agent's `search_voices` and is refused unless
ElevenLabs speaks with a key and the Agent ships voice search.

RPC v111 adds the optional prompt-cache deadline to chat usage and owner
snapshots. `chat.prompt_cache` reads the current direct chat's clock or its
durable context generation without constructing an Agent. The unsolicited
`chat.prompt_cache_changed` notification identifies only the profile home and
chat. The server re-reads under the current route instead of applying a value
from an asynchronous warmer callback.

RPC v110 extends `providers.model_ids` with `usage_window_model_ids` for the
Nous window-plan catalog introduced in Agent v0.23.6. The sidecar supplies an
empty `top_tier_model_ids` for that dialect and maps the native free and
subscription-billed rows to `usage_levels`. The server uses all-scope gauges
for the reported window models and retains tier-scoped gauges for older
Agents. The HTTP picker still uses the existing allowance states.

RPC v56 adds `plugins.buffers`, the fixed, profile-scoped managed-buffer adapter.
Peers using RPC v54 or v55 fail the handshake before the new source can be used.
The [managed-buffer contract](../CONTRACTS.md#managed-session-buffers) defines its
bounds, permissions and unconditional native write semantics.

The read-only HTTP `POST /api/crons/context-sources` projects eligible context
choices from accessible, managed jobs in the editor's execution store. The server
excludes the edited/source job and marks ineligible selected references
`selectable: false` so the client can offer removal without offering them again.
The Web form renders these explicit choices and does not filter its global job
list to infer eligibility. This is a server projection, with no new sidecar RPC.

`models.speed_tiers` batches model/provider/base-URL routes through the Agent's
`resolve_fast_mode_overrides`. Its tier rows carry the tier identity and the
`service_tier` value to persist. Anthropic Fast saves `priority` but sends
`speed: fast`; Ultrafast is offered only when the resolver supports that exact
tier. Agents with the older resolver signature offer Fast only. Without a
resolver, the legacy GPT-5/o-series gate applies only on first-party OpenAI
routes. Failed lookups offer no paid tiers and block writes that would otherwise
erase a saved tier. Chat uses the same helper against its resolved runtime URL.

### Parent admission for transcript-only delegation deliveries

RPC v38 introduces these completion claim and reconciliation semantics. Both
protocol constants and the recorded runtime fixture advance together, so a v37
server cannot connect and replay delivered results without admission receipts.

The Agent can persist an `async_delegation_complete` notification and acknowledge
its global ledger without starting the Web parent. `process.drain` reconciles
these typed deliveries across the same contained profile homes as pending replay.
It requires a delivered final ledger event, a matching notification in the exact
parent's compression lineage, and a delivery within the Agent replay window.
The bounded scan advances a separate cursor per profile and wraps after the final
page, so accepted rows cannot starve later deliveries. Interim notices, presentation
suppression, unrelated transcripts, pending claims,
and arbitrary delivered ledger rows do not qualify. Reconciliation reads Agent
SQLite state only; it never resets a delivered flag or runs a child again.

Candidates use the normal completion queue, routing, deferral and turn admission.
Their `reconciliation_profile_home` must match the Web session's owning home.
`process.claim_delivery` rechecks the typed proof at admission and returns an
empty claim for these already globally delivered results. A pending claim owned
by another consumer returns `retryable: true`, retaining the Web wakeup.

Web stores `completion_acceptances` in the owning session, keyed by canonical
profile home and delegation ID. Each value is the admitted stream ID, written in
the same atomic save as the pending prompt, before the worker starts. The drain
checks these durable receipts before replay; nothing else proves admission.
Delegation payloads enter the in-memory deferred queue before persistence. A failed
held-file write or session save retains that entry and schedules the existing retry
timer, so a live result does not depend on an Agent orphan sweep. Payloads extend
the existing `_wakeup_held.json` mechanism across busy,
Stop, sealed-snapshot and provider-pause deferrals. Deleted sessions discard their
held payloads. Stop's `automatic_turns_stop_held` session metadata survives restart
and clears when the user's next turn is admitted. A failed hold write keeps the
in-memory Stop hold and still interrupts the Agent. Existing Stable readers ignore
the additive metadata. Both instances share one Web server's per-session drain
serialization; this does not introduce multi-server shared-state support.

The existing background-update projection uses the structured delegation event
to render an unknown result as a notice needing attention. A typed Agent row's
`completed_count` alone is not evidence of success.

`models.selection_warnings` evaluates the profile's Agent selection guard registry
without mutating the session or evicting its Agent. It receives current and target
model/provider identities and measured context, falling back to the profile's
cached Agent and then its read-only persisted usage anchor. A provider change
cannot count as a same-model cache-preserving selection. RPC version 42 adds this
method; version 41 peers fail the handshake before attempting it.

## Provider balance credentials

RPC v43 adds scoped environment names, key presence, and opaque credential
revisions to usage reads;
v42 and earlier peers fail the handshake before reading incompatible results.

`usage.balance` and `usage.pool` accept a raw `api_key` or an ordered `env_vars`
list. With no explicit key (and no `credential_id` for a balance read), the
sidecar resolves those names with the Agent's `get_env_value_prefer_dotenv`
inside `scoped_home`, including the profile's secret sources. Older Agents
without that resolver use `agent.secret_scope.get_secret`; if neither scoped
resolver exists, the sidecar returns no key. The sidecar never reads the process
environment directly as a fallback. Unresolved `op://` references
are never sent to a balance endpoint. Pool-account reads keep their own runtime
key and never fall back to another configured account. Resolved secrets stay in
the sidecar; pool matching returns `matches_api_key` and a `has_api_key` boolean.
Quota source membership uses that scoped presence even when the server has no
raw key, and suppresses the provider source only when a pool account matches it.

`usage.pool_providers` accepts `key_envs`, mapping providers to their ordered
environment names. It returns presence and a process-salted HMAC revision for
each resolved key. Resolved keys and the salt never leave the sidecar. The
server checks this metadata before reusing provider/model catalogs or session
repair data and includes revisions in its existing source fingerprint. Concurrent
metadata reads for the same profile and source identity share one request. A failed metadata read keeps
last-confirmed display identity but cannot authorize session-model repair. A
sidecar restart changes the opaque revisions and invalidates those caches.

## Gateway lifecycle consent

`gateway.control` and `gateway.restart` accept optional `interrupt: boolean`,
defaulting to false. For an installed Agent with `hermes_cli.gateway_lifecycle_guards`,
stop and restart pass `--yes` only with explicit consent, and restart always passes
`--detach`. Older Agents retain their original command line. An exit-1 live-work
refusal returns `busy_live_work` with the bounded Agent reason line.

Tools actions and explicit operational restarts consent to interruption. The
post-update restart queue passes its Restart now intent; automatic attempts wait
on live-work refusals, retain the notification and poll again. Existing gateway
counts remain advisory; the Agent guard also covers cron and delegated work.

### Startup correlation

The request envelope optionally carries `trace_id` (UUID). It is diagnostic
metadata, not an execution or admission key; older peers may ignore it.
`CallContext` captures receipt and worker start separately for `chat.start` and
passes its recorder explicitly into the chat handler. Callback threads retain
that call's recorder rather than consulting process-global session context.
Bounded redacted startup records go to stderr, never to a per-token RPC stream
or a client endpoint. See [the startup breakdown](../troubleshooting.md#chat-startup-phase-breakdown)
for process clock limits, retrieval, and unsupported provider boundaries.

## Native model picks

`gateway.session` preserves `session.mutate` receipts separately from prompt admissions.
The server maps model receipts and `session.updated` outcomes to `model_change` on the
owner-action response and `owner_attachment` view. An applied receipt has no `status`;
`deferred` retains the committed model until the next turn boundary. A guarded pick
carries the owner's message, target model/provider and `confirm` token. The existing
confirmation dialog re-sends that token as `payload.confirm` with current owner fences.

A level travels the same way. `operation: reasoning` takes `{effort}`, null gives the level
back to the profile, and a model payload's `reasoning` commits both in one mutation. A
busy owner answers `deferred` and keeps the actual level until the turn ends. The server
projects `owner_attachment.reasoning_control` from the owner's `reasoning_effort` and
`reasoning_effort_wire` session info, never from the profile config; an owner that reports
neither has no control. After a lost acknowledgement it reads the owner back and never
resends the write.
RPC v79 adds the `reasoning` operation and the `models.parse_switch_args` `reasoning` result.

A native idle mutation has no execution stamp. Its session-scoped subscription and replay
still carry it; turn-generation filtering must not discard it. Observation of a deferred
pick stays attached past the idle notification until its outcome is projected. In-flight
model mutations fence idle settlement before dispatch; every result releases that fence
and rechecks settlement through the ordered owner-event queue. Outcomes
are observations in server memory, scoped by profile home, session, authority and replay
epoch. They never write a second session or change the owner's canonical transcript.

### Plugin settings and live MCP application

`plugins.settings_save` persists declared settings before reconciling live MCP
launch inputs on its RPC worker under the saved profile's scope. It uses the
Agent package reader, server-name normalizer, ownership map, and native serialized
reconnect helper. Native-config name collisions and servers owned by another
plugin are excluded. Unchanged inputs keep their connection; borrower detachment
and reconnection remain Agent-owned. Changed connections refresh the saved
profile's cached Agent tool schemas through the existing MCP refresh path.

The result's `runtime_application` is separate from persistence: `applied`,
`restart_required` when the installed Agent lacks the helper or reports a failed
connection, and `unknown` when reconnect completion cannot be confirmed. Runtime
failures retain confirmed saved settings and secrets, never trigger an automatic
reconnect retry, and expose no exception or launch environment. The HTTP save
result always includes this field; an older sidecar without it projects
`restart_required`. A lost save response remains HTTP 503
`plugin_settings_unconfirmed`, preserving secrets for readback rather than
rolling back an operation that may already have persisted.


### Stopping background work

RPC v52 adds `process.stop`. It receives the profile home, owning session id and process/delegation id.
It rechecks ownership before killing a process with `consume_output: false` or
requesting cooperative interruption of a delegation's active subagents. Split units
select only their task indexes within the call's shared subagent roster. Child
ownership matches the unit's captured execution parent, so compression rotations
do not lose control of work still owned by the original Web session. It returns
`stopped`, `not_running` or `not_found`; failed kills/interruptions remain errors.
A stop request never fabricates a terminal receipt. The Agent's existing completion
path settles the row. The HTTP server publishes `can_stop` only for confirmed running
owned work, and both Background work and Agents reuse the same Stop/Dismiss action.
Native owner controls are outside this direct-sidecar API.

### Native owner work

RPC v88 adds the closed `gateway.session` actions `work_list`, `work_tail`, `work_stop`
and `work_steer` (TAL-1336). `work_list` reads the session's `process.list` and
`subagent.list` from its owner without resuming it, and marks a subagent `resident`
when the owner serves its `subagent.tail`: a child of a rebuilt parent stays listed
read-only. A cold session reads as empty; a managed worker the owner cannot project
is refused `unsupported_projection`. The controls carry the listed `authority_epoch`
and are refused `owner_changed` for another owner before anything is sent. Stop is
`process.kill` for one process or `subagent.interrupt` for one child, never the
session-wide `process.stop` or the owner-wide `delegation.pause`; the owner's
`not_found`, exited and rejected verdicts are returned as they are. The HTTP server
lists these rows beside the session's own work under opaque ids bound to the profile
home, session and owner authority, stores nothing for them, and publishes `can_stop`,
`can_steer` and `result_available` from the owner's answer. `owner_work` on
`/api/background/tasks` says whether the owner's work could be read. An open owner
observation announces `subagent.spawn_requested`, `subagent.start`, `subagent.complete`
and `background.complete` so clients reread; nothing opens an observation for
Background Work.

Hermes Agent v1.1.1 lists a subagent it has built as `queued`, with no `started_at`,
until a slot frees (TAL-3370). The sidecar passes the status through; the HTTP server
publishes that row as live work (`status: running`) with `waiting: true`, which its
owner can stop but not steer, and leaves it out of `worker_count`.

### Native owner path completion

RPC v106 adds the closed `gateway.session` action `complete_path` (TAL-1342). It takes
one `word` (at most 512 characters) and nothing else: no `cwd` or root travels, and an
extra field is `invalid_params`. The adapter sends the owner's `complete.path` with the
session id and the word, without resuming the session; the owner lists the session's
frozen workspace and answers nothing for a sandbox, SSH or other remote backend. A cold
session is refused `not_found`; more than 100 items or an item without string `text`,
`display` and `meta` is refused `owner_completion_invalid`. The HTTP server
(`POST /api/chat/path-completions`) finds the word before the caret, refuses an
absolute, home or parent word before asking, drops any candidate outside the
workspace, and ships at most 30 candidates with their label, kind and insertion text.

### Context inspection

`chat.context_detail` reads a matching resident Agent in the requested profile,
model, provider and workspace. With no resident Agent it measures the session row's
stored system prompt and tool pin through the Agent's `stored_context_breakdown`,
opening `state.db` read-only; that read reports category estimates only, with
unknown occupancy and no context files. Stored reads are capped per sidecar and a
read past the cap is refused as unavailable, while the HTTP server coalesces parallel
reads of one context. It never creates an Agent or calls a model provider.
`gateway.session` with `action: context_detail` uses the authenticated owner's
`session.context_breakdown` and optional `session.stats`, fenced by the resumed
session identity, revision, authority/replay epochs and execution generation.
Both paths use the same bounded metadata projection. Category estimates remain
independent of occupancy, with explicit provenance and unknown counters. File
bodies, private paths, arbitrary labels and diagnostics never cross this boundary.

`GET /api/session/context-detail` requires the displayed `context_detail_key`,
applies session visibility, and rejects reads from a different rendered identity
or a resident session that changes before the read returns. Workspace changes
retire the cached resident Agent through the existing session-update boundary.
Session views carry an opaque
`context_detail_key` so clients discard details on context/owner replacement.
Web mounts the query only inside the existing open ring popover or mobile context
row, with no retained cache. Unsupported reads and sessions with no stored prompt
are unavailable.

RPC version 55 adds `drafts.review`, the profile/session-scoped outbound draft
adapter. Its read/edit/approve variants share typed producer content and action
fields. It does not import producer code or call its unsafe HTTP approval route.
The reviewed source identity and explicit native plugin consent are revalidated;
SQLite transactions serialize version checks and writes with native tool writers.
No send or chat-start action is exposed by this method.

### Declared MCP costs

RPC v58 adds `mcp.cost_policies`. The server supplies its profile's saved native
server entries; the sidecar uses the installed Agent parser and the scoped cached
portable-package declarations. This read never calls a tool, reconnects a server,
or changes a runtime's frozen policy. It returns validated scalar/range/note values,
explicit native overrides, field sources and a package-declaration fingerprint.
Validation errors expose fixed wording rather than raw config values.

`GET /api/mcp/servers` includes an optional `cost_policy` on each applicable row.
`PUT /api/mcp/servers/{name}` accepts `cost_policy` and `config_revision` as a
policy-only patch. Null removes a native key, zero is explicit, and omitted keys
are preserved. The server checks the whole-config/profile/package revision under
the existing config update lock and validates the resulting policy before writing.
Package-only rows cannot be edited; native overrides inherit omitted package keys.
Every view reports `provenance: declared_estimate`, `reload_required: true` and
`runtime_state: unknown`. Saved declarations do not attest any owner's loaded
policy. The existing profile-scoped Reload MCP command remains an explicit action.

### Nous account result

RPC version 60 adds `providers.nous_account`, the optional `nous_account` OAuth
completion field, and the optional `nous_account_id` fence on `connectors.connect`.
The shared `NousAccountSchema` also appears on public provider rows and OAuth
responses. `approved` still means credentials were saved, independently of handoff
state. The sidecar reads native `handoff_status` / `wire_status`, masks email,
allowlists app IDs and copy inputs, and proves the selected record's destination
with the native binding helper even for terminal records. Raw native records,
credentials and exception details never enter this projection.

The bounded display cache holds at most 32 profile/account identities and retains
last-confirmed fields with `unavailable` on native read failure. It never writes a
transfer ledger or dispatches retries. The native worker owns progress. A flow
captures its account identity inside the persistence guard; late completion or
polling cannot adopt a replacement account. A response whose identity changes
during its read is discarded. Unknown identity clears the display.

The shared sign-in panel observes sequentially, at server `poll_after`, for at
most 120 reads per start. Provider rows use the same field with one Query owner
and the same bound. Reopening or refreshing reads native state again. A failed
transport read retains the last display with an unavailable notice. Provider RPC
failures use the catalog's existing source-fenced lookup cache and the optional
`nous_account_error` field without failing other provider rows. Changed credential
or configuration fingerprints discard the cached identity and reconnect actions. Reconnect is
explicit and checks profile/account identity, the current dropped-app result and
live catalog before composing the native connector operation, without provisioning
an identity. The native account starter always creates a live-credential client in
its later thread, so result reconnects instead reuse its `ConnectionOperation`,
`ConnectorClient`, `managed_kind` and `drive_operation` with an injected header
provider. Every request verifies both the current profile identity and the bearer
subject without refreshing. Rejoins, reads and retries keep that fence; an account
change settles the operation and removes its link from the current account's view. App presentation of these optional fields is tracked separately.

RPC v62 adds `skills.revisions`, the bounded read-only store adapter described in
[Saved skill revisions](../CONTRACTS.md#saved-skill-revisions). Inspection passes
`load_plugins=False` and `recover_processes=False` to the existing profile scope.
Both native context-local and legacy environment profile bindings retain those
flags. Other calls retain their existing process-recovery behavior. A v61 peer
is rejected at handshake before Agent loading.

RPC v70 adds `skills.replay_plan` and `skills.replay_case` for
[Saved-check replay](../CONTRACTS.md#saved-check-replay) and makes
`skills.revisions.replay_available` a boolean. Both run in the profile scope with
`load_plugins=False` and `recover_processes=False`. `skills.replay_case` raises
`invalid_params` or `route_unsupported` only before its single provider request;
afterwards it reports `completed`, `error` or `unknown`.

RPC v65 adds `profiles.import` with `discover`, `preview`, `apply` and read-only
`result` actions. The shared result is `AgentImportResultSchema`. The adapter
loads attested structured importer/sync APIs, not plugin CLI output or Desktop
code. See Agent profile import in `docs/CONTRACTS.md`.

RPC v80 adds the `grok-bot` and `openbot` sources, the `export_text` preview param
and the `available`, `input`, `detail` and `export_prompt` source row fields.
