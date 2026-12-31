# SSE streams and capability signaling

Cross-client reference for the server-sent events (SSE) endpoints Hermes WebUI
exposes. Browser and non-browser clients (Android wrapper, CLI observers)
should integrate against this page so every client describes the same
behavior.

All endpoints below are served by the WebUI origin and sit behind the same
authentication as every other `/api/*` route: when a WebUI password or OIDC
is configured, clients must authenticate before opening any stream.

Each connection resolves reasoning visibility when it starts and refreshes it
at most once per `SSE_HEARTBEAT_INTERVAL_MS` (5 s), on a frame or an idle
heartbeat. A changed or unreadable config hides reasoning while the matching
config read is pending. Already-refreshed in-memory preferences apply immediately,
including Show on an attached owner watch, without checking the file again.
This avoids checking the config file for every token.
Tool redaction uses the current in-memory settings snapshot, so a completed
settings write changes redaction immediately without reading the config file.

## Endpoint inventory

| Endpoint | Availability | Purpose |
|---|---|---|
| `GET /api/chat/stream?stream_id=<id>` | Always on | Live agent-turn relay (tokens, tool calls, approvals, `done`, `stream_end`). Falls back to run-journal replay when the in-memory stream is gone. Resume cursors: `after_event_id` / `after_seq` query params, with the standard `Last-Event-ID` header as fallback. Journal-backed events carry `id: <stream_id>:<seq>`; opaque runner cursors are emitted in an owner-bound `runner-v1` envelope so automatic reconnect cannot apply one run's cursor to another. An invalid/foreign/ahead-of-stream cursor is honored as replay-from-start rather than silently skipping events. |
| `GET /api/session/stream?session_id=<id>` | Always on | Persistent per-session channel that survives across agent turns (`initial`, `server_turn_started`, `session-updated`, `message_queue`, `bg_task_complete`). This is the stream the WebUI frontend keeps open per session and the stream non-browser clients should prefer for background session updates. Reconnects replay what was missed; see [Session stream cursors](#session-stream-cursors). |
| `GET /api/sessions/events` | Always on | Global session-list invalidation (`initial` on every connection, then `sessions_changed` + keepalives). Both events signal a re-read of `/api/sessions`, not a per-session lifecycle feed. Web polls only while this stream is down and the tab is visible. With `?gateway=1` the same connection also carries the gateway feed — see [Merged sidebar stream](#merged-sidebar-stream). |
| `GET /api/sessions/{session_id}/events` | Always on | Per-session run-journal relay with `Last-Event-ID` / `after_event_id` resume and snapshot fallback. See `docs/rfcs/session-sse-contract-v1.md` for the contract and its proof gates. |
| `GET /api/kanban/events/stream?since=<cursor>&board=<slug>` | Always on | Kanban write feed: `hello` with the starting cursor, then `events` batches with `id: <cursor>`. A valid nonnegative integer `Last-Event-ID` header wins over `since`, so an automatic reconnect resumes where it stopped instead of replaying from the page's original snapshot cursor; a missing or malformed header falls back to `since`, then `0`. Every stream on one board shares one sidecar poll: 1 s, doubling after five empty pages up to 5 s, and back to 1 s on any event or new stream. |
| `GET /api/sessions/gateway/stream` | Optional | Real-time updates for CLI/TUI/messaging (agent) sessions merged into the sidebar. Only streams while any of the six Settings › Navigation switches for chats from outside Talaria is on (`show_cli_sessions`, `show_claude_code_sessions`, `show_messaging_sessions`, `show_cron_sessions`, `show_webhook_sessions`, `show_kanban_sessions`) and the gateway watcher thread is running. Still served for clients that subscribe to it directly; the browser frontend now takes this feed over `/api/sessions/events?gateway=1` instead. |

The authoritative `event:` names on `/api/chat/stream` are listed in the
**Authoritative emitted events** table of
[`docs/rfcs/session-sse-contract-v1.md`](rfcs/session-sse-contract-v1.md).

## Approval and clarify prompts

`/api/chat/stream` pushes `approval` and `clarify` frames during a turn. The
browser frontend does not open the dedicated `/api/approval/stream` and
`/api/clarify/stream` endpoints (that would spend two more sockets); it polls
`/api/approval/pending` and `/api/clarify/pending` instead, gated on the chat
stream's health:

- While the turn's chat stream is attached and has received its `open` with no
  error since, the polls drop to a 15 s safety cadence — the subscriber queue is
  bounded, so a frame dropped for a slow consumer still surfaces within one
  interval.
- On every (re)attach and on the stream's `error` handler the client polls each
  endpoint once immediately, then polls at 1500 ms / 3000 ms until the stream
  reports `open` again. This closes the gap between the last poll and the
  subscribe.
- A hidden tab issues no polls at all; one catch-up poll runs when it is shown.

The clarify read goes further, because the server backfills frames a slow
consumer dropped and replays missed ones on attach, and a command's prompt
reaches the chat stream of any turn running beside it. On a healthy stream it
runs on every `clarify` frame and has no timer, unless a prompt is showing or the
last read failed: a head that clears (another tab, expiry) may send no frame, and
a failed read has no frame left to retry it, so both keep the 15 s cadence. While
the stream reconnects it reads every 15 s, and until the stream first opens every
1500 ms.

Dedicated plugin commands can ask without a chat turn. While a session-bound
command request is in flight, Web reads the same clarification queue at the
existing recovery cadence. App opens its existing prompt monitors for that
request and keeps its 150-second command timeout. Both render server-owned
steps and submit the usual keyed answers. Leaving the command context cancels
the request and withdraws its question; it does not replay the command.

Non-browser clients that hold the chat stream open can follow the same rule.

A clarify head carries server-owned `steps` (`qid`, `question`, `choices`,
`multi_select`), in order; a single-question prompt is one `q0` step. Clients
answer with `POST /api/clarify/respond` and `answers` keyed by `qid` (a list for
a multi-select step); the server shapes the reply the Agent expects. A raw
`response` string is also accepted: the server maps a single answer, multi-select
JSON array, or batch `{"answers": {...}}` envelope to the pending steps and
validates every answer before relaying it. Legacy Agent single-question frames
retain their raw reply format.

A head with a `vault` object is the Agent's password-manager prompt instead
(`vault_unlock`, `vault_save_login`, `vault_code`): no `steps`, and `vault`
carries the display fields, the inputs (`fields`, each `key` and whether it is
`secure`), and `timeout_at`. Clients answer it with `answers` keyed by field
`key`, or `decline: true`; any empty input declines too. The answer goes to the
Agent only: the response does not echo it and the server keeps no copy.

The pending endpoints and their dedicated streams include `withdrawn` for a
session's last timed-out, interrupted, or shutdown prompt when no prompt
replaces it. The chat stream includes it on `approval_cleared` and on the
settled `clarify` frame. An answer elsewhere and an explicit Stop do not
leave a notice. The next admitted turn or new prompt clears the notice.

## Settled runs on the session-list stream

A `sessions_changed` event that a run's settlement caused names that run in
`stream_id` (`session_done`, `session_error`, `session_cancel` and the run's
`web_completion`). A tab that followed the run already holds the settled chat
from its terminal frame, so it does not read the chat again. The field is absent
for every other change, and when another change was merged into the event, so a
client reads the chat then, however soon after the run it comes.

## Merged sidebar stream

A browser allows six concurrent HTTP/1.1 connections per origin, and every SSE
endpoint above holds one for as long as it is open. `/api/sessions/events` and
`/api/sessions/gateway/stream` are both global sidebar concerns that a tab
opens together, so `?gateway=1` serves them over a single connection:

```
GET /api/sessions/events?gateway=1
```

- Event names and payloads are unchanged from the two separate endpoints. Every
  frame gains a `stream` discriminator — `"sessions"` for session-list
  invalidation, `"gateway"` for watcher frames — so a client routes each frame
  to the handler it already had.
- The connection opens with `initial {stream: "sessions"}` to resync the list,
  followed by a `gateway_status` event carrying the same payload
  as `?probe=1` below. Because the session-events half stays healthy when the
  gateway half cannot attach, an unusable gateway never surfaces as a transport
  error; this frame is what tells a client to start its `fallback_poll_ms`
  polling instead.
- The merged connection sends no connect-time gateway snapshot: `initial`
  already makes the client re-read `/api/sessions`, which includes the Agent
  rows. A gateway `sessions_changed` names no `session_id`, so a client
  refreshes every cached session on it; sending one at connect would re-read
  the open transcript on every page load (TAL-1838). Later `sessions_changed`
  frames carry real watcher changes.
- When the gateway watcher is replaced (a profile switch restarts it), the
  server ends the response rather than downgrading the gateway half in place, so
  the client's automatic reconnect resubscribes both halves against the live
  watcher registry.
- Without `?gateway=1` the endpoint behaves exactly as before, so existing
  subscribers are unaffected.

The standalone `/api/sessions/gateway/stream` endpoint was removed with the
TypeScript backend; `?gateway=1` on `/api/sessions/events` is the only gateway feed.

## Gateway watcher change detection

After projection, the watcher compares every field of its compact public rows,
including title, model and source metadata. Row order alone does not publish an
event. A title-only rename publishes without changing activity timestamps or
message counts; private cache metadata stays outside the comparison.

The gateway watcher (`packages/server/src/sessions/gateway-watcher.ts`) is what turns writes to the
agent's `state.db` into `sessions_changed` events on the streams above. It polls
on a `POLL_INTERVAL` of 5s per profile, and the cost of a tick is fixed — it does
not grow with the number of sessions or messages in the store.

Each tick reads an O(1) invalidation signal (`_cheap_change_fingerprint`):

- `MAX(rowid)` on `sessions` and on `messages` — two index lookups, no scan and
  no join. These advance on every INSERT.
- the size and mtime of `state.db` and `state.db-wal`, plus SQLite's file-change
  counter (main-file header bytes 24:28). These move on every commit, so the
  in-place UPDATEs (a title rename, an `archived` flag, a `role` retag) and the
  mid-table DELETEs that `MAX(rowid)` cannot see are caught too.

When that signal moves or cannot be read, the watcher reads `CliSessionSource`
for the profile. This shares the sidebar's bounded windows and five-second cache,
keyed by the database, WAL and session-index revisions, rather than projecting a
separate 200-row window. The event retains its compact `sessions` row shape.
An idle tick skips the shared read until the parity pass is due. Failed database
reads and row-metadata builds leave the last successful fingerprint and snapshot
unchanged so the next tick retries, including when the failed result is cached.

A watcher keeps ticking after its last subscriber leaves, but a tick with no
subscribers reads nothing at all: not the signal and not the projection. It also
forgets its last fingerprint and snapshot hash, which makes the first tick after
a subscriber attaches project and publish the current snapshot.

Two consequences worth knowing before changing this:

- **The signal is not scoped to sidebar-visible sources.** cron/webui write churn
  invalidates it too and costs one bounded projection. `_snapshot_hash` is still
  the notification gate, so those extra projections never publish an event.
- **`PROJECTION_PARITY_INTERVAL` (300s) is a backstop, not the detection path.**
  In WAL mode a checkpoint can restart the WAL at a size the file already had,
  and the main-file change counter only advances at checkpoint, so a pure UPDATE
  in that window is visible through mtime alone — which can collide on a
  coarse-granularity filesystem. The parity projection bounds that residue. It is
  reached only when the O(1) signal reports idle, so it never affects tick cost.

A failing watcher is no longer silent. The poll loop, the change check, and the
projection all route their exceptions through `GatewayWatcher._warn_failure`,
which logs at **warning** with the reason, the resolved `state.db` path, and the
traceback, rate limited to one per `ERROR_LOG_INTERVAL` (60s) with the rest at
debug. A stalled sidebar caused by a schema change or a permission error is
diagnosable from the log alone; previously it left nothing above debug. This
matters because the projection converts every exception into `None` rather than
propagating it, so the failure is only observable where it is caught.

## Gateway probe scope (important for non-browser clients)

`GET /api/sessions/gateway/stream?probe=1` returns a JSON capability payload
for the **optional gateway stream only** instead of holding an SSE connection:

```json
{
  "enabled": false,
  "ok": false,
  "watcher_running": false,
  "fallback_poll_ms": 30000,
  "error": "agent sessions not enabled",
  "scope": "gateway_sessions",
  "session_stream_available": true,
  "session_stream_path": "/api/session/stream"
}
```

- `404` + `error: "agent sessions not enabled"` means only that the optional
  gateway/agent-sessions stream is disabled on this server.
- `503` + `error: "watcher not started"` means the setting is on but the
  gateway watcher thread is not running.
- `200` with `ok: true` means gateway SSE is usable.

**A negative gateway probe result must not be treated as "SSE unavailable".**
The persistent per-session stream (`/api/session/stream`) and the chat-turn
relay (`/api/chat/stream`) are always on and are not gated by the Agent
sessions setting. The `scope`, `session_stream_available`, and
`session_stream_path` fields make this explicit so clients do not need to
infer it from the status code. Clients that only need session updates should
use `/api/session/stream` directly; the gateway probe is only relevant for
clients that display CLI/TUI/messaging sessions.

## Heartbeats and proxy behavior

- All long-lived streams emit SSE keepalive comment lines on the
  `_SSE_HEARTBEAT_INTERVAL_SECONDS` cadence (currently 5 seconds), which is
  short enough to survive typical reverse-proxy idle timeouts.
- Handlers send `X-Accel-Buffering: no` so nginx-style proxies pass events
  through unbuffered.
- Deployments behind buffering proxies that read-until-close (notably
  Tornado-based `jupyter-server-proxy`) can set `TALARIA_WEB_SSE_CHUNKED=1`
  to frame each event as an HTTP/1.1 chunk. The default wire format is
  unchanged when the flag is unset.

## Stream lease

A reverse proxy can keep acknowledging a stream after the browser behind it has
gone, so heartbeats keep succeeding and the socket never closes. Every feed with
no natural end therefore stops after a 300 s lease: `/api/session/stream`,
`/api/sessions/events`, `/api/sessions/gateway/stream`,
`/api/sessions/{session_id}/events`, `/api/groups/stream`,
`/api/kanban/events/stream` and `/api/terminal/output`.

- At the lease the server ends the response with `res.end()`. It adds no
  `Connection: close` header for this. A live client reconnects, and a dead one
  releases its stream slot, subscriber and any native observation. The budget of
  eight streams per identity is unchanged.
- A reader that has stopped draining cannot receive that end, so its socket is
  closed instead.
- `/api/chat/stream`, `/api/approval/stream` and `/api/clarify/stream` end with
  their run and have no lease.

`SseWriter` owns the deadline: `ready()` turns false at the lease, and `waitMs()`
cuts each wait short. Clients treat a rotation as an ordinary reconnect and show
no reconnecting or error state. `/api/sessions/events` and the groups stream send
a fresh snapshot on connect; the journal, kanban and terminal streams resume from
`Last-Event-ID`.

## Session stream cursors

`/api/session/stream` resumes from the standard `Last-Event-ID` header. Each frame
from the session's channel carries its own cursor as its `id:` line:

```
session-channel:<token>@<seq>
```

`<token>` names the channel incarnation and `<seq>` is the frame's channel-scoped
sequence, starting at 1. Payloads are unchanged. The cursor is opaque to clients.

- The channel retains its last 32 frames. Frames emitted between connections are
  retained too, so nothing in the reconnect gap is lost.
- The `initial` frame carries a cursor without using a history slot. It names the
  position the connection resumes from, or the channel's newest frame when
  nothing is replayed, so a client that sees only `initial` keeps its place.
- A reconnect replays retained frames strictly after the cursor's sequence, in
  order, each once. Delivery and history are updated in one synchronous step, so
  their order cannot differ.
- A channel survives its last subscriber for 60 s. After that the next subscribe
  starts a new incarnation.
- An unknown, malformed, evicted, future or foreign-incarnation cursor replays
  nothing and falls back to the existing recovery: `server_turn_started` for an
  active run, otherwise `session-updated` from `known_revision`, or from an older
  client's `known_count`. A connection with no
  cursor receives no old frames.
- Recovery frames carry no `id:` line, so they do not move a client's cursor.

`message_queue` carries the chat's whole queue of waiting messages after every change
(TAL-3609). A chat that ever queued one also sends its current queue at connect, without
an `id:` line, since a change made while a client was still opening is in no frame it
receives. Clients keep the copy with the higher `revision`.

The stream also reports a changed transcript (TAL-3607). A client sends the
`revision` of the page it shows as `known_revision`, or `none` before it shows
one, which reports the current revision once. At connect and on every idle
tick the server compares it with the `revision` a page would carry now, and any
difference sends `session-updated` with the new `revision` and
`source: "transcript"`. A clear, an undo or an edit counts as much as a message
added outside Web. The comparison reads nothing while neither the chat nor its
profile's `state.db` was written, and it pauses while a run or the Agent's owner
publishes the chat through its own stream. Web skips the reread when its cached
page already carries the reported revision.

## Session-list cursors

`/api/sessions/events` resumes Web completion sounds from the standard
`Last-Event-ID` header. The `initial` frame and each session-list
`sessions_changed` frame carry the bus version as their `id:` line, a decimal
integer. Gateway frames on the merged stream carry none.

- The bus retains its last 32 `web_audio` completions with their versions.
- A reconnect whose cursor is at or below the current version receives, right
  after `initial`, one `sessions_changed` frame (`reason: "web_completion"`)
  carrying the retained, unexpired completions newer than the cursor. The same
  profile and person rules as a live event apply, so another profile or person
  never receives one. While that frame is pending, `initial` repeats the
  client's cursor, so a connection lost between the two frames resumes from the
  same place.
- No cursor, a malformed one or a future one (from another server process)
  replays nothing, so a fresh tab never plays an old sound.
- Clients still claim each completion by `scope` and `identity`, so a repeat
  delivery never plays twice.

## Live dictation WebSocket

`GET /api/transcribe/stream` is the one WebSocket route (TAL-802). It is
offered when `GET /api/transcribe/capability` reports `streaming: true`: the
profile sets `stt.streaming: true` and its STT provider has a live wire with
credentials. The client sends `{"sample_rate": N}` (8000-48000), binary s16le
mono PCM frames, then `{"eos": true}`; the server answers `partial` text events,
then one `final` or `error`, and closes. A close before `final` cancels the
provider session. The frames are `TranscribeStream*Schema` in
`packages/contracts/src/transcribe-stream.ts`, with an example exchange in
`contracts/fixtures/transcribe-stream.json`.

On Stop, the browser flushes its microphone worklet and sends the final PCM
block before EOS. While connecting, the browser queues at most 256 KiB of
PCM. Once open, the same limit applies to the WebSocket's send buffer,
including each frame about to be sent. If either queue would exceed the limit
or the worklet cannot acknowledge Stop, the browser closes the live stream
and uses the local recording on Stop. Cancel discards the recording and
closes the stream without EOS or an upload.

The server sets `has_usable_transcript` on the final frame and on the
`POST /api/transcribe` result. A false value tells the composer to keep the
draft and show its no-speech notice.

The handshake passes the same authentication and profile cookie as every
`/api/*` route, plus the same-origin browser check. The provider session and
its keys stay on the server. A reverse proxy must forward WebSocket upgrades
for live text; without them the browser keeps its local recording and
transcribes it through `POST /api/transcribe`.
