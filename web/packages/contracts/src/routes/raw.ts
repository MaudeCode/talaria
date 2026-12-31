/**
 * Byte-stream routes the server implements outside oRPC (file bodies, ZIP
 * streams, multipart uploads, downloads). They are documented here so the
 * generated OpenAPI document covers every HTTP path a consumer may call.
 */

import { SpeechFormatSchema } from '../views.js'

export interface RawRoute {
  method: 'GET' | 'POST'
  path: string
  summary: string
  tags: string[]
  query?: Record<string, { description: string; required?: boolean; enum?: readonly string[] }>
  requestBody?: { contentType: string; description: string }
  /** One media type, or several when the route answers different ones (an SSE route's JSON probe). */
  responses: Record<number, { description: string; contentType?: string | string[]; headers?: Record<string, string> }>
}

export const RAW_ROUTES: readonly RawRoute[] = [
  {
    method: 'GET', path: '/api/groups/stream', summary: 'Authorized discussion snapshots, projected from the native monotonic room log. Reconnect replaces the bounded window; clients never replay raw native events.', tags: ['groups'],
    query: { room_id: { description: 'Discussion in the active profile and authenticated owner scope.', required: true } },
    responses: { 200: { description: 'GroupStreamEvent snapshot stream with keepalives.', contentType: 'text/event-stream' }, 400: { description: 'Invalid room identity.', contentType: 'application/json' }, 409: { description: 'Native room unavailable.', contentType: 'application/json' }, 503: { description: 'Client stream limit reached.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/groups/file', summary: 'Authenticated, event-bound native discussion attachment bytes. Native digest, size and custody are rechecked; Agent paths are never accepted.', tags: ['groups'],
    query: { room_id: { description: 'Discussion id.', required: true }, identity: { description: 'Opaque current room identity.', required: true }, event_id: { description: 'Committed native message event.', required: true }, attachment_id: { description: 'Native attachment capability.', required: true } },
    responses: { 200: { description: 'Verified attachment bytes.', contentType: 'application/octet-stream' }, 404: { description: 'Attachment unavailable.', contentType: 'application/json' }, 409: { description: 'Room identity changed.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/auth/oidc/start', summary: 'Redirect the browser to the configured OIDC provider (302, `Cache-Control: no-store`).', tags: ['auth'],
    query: { next: { description: 'Safe path-absolute return target after login.' }, mount_path: { description: 'The browser page\'s mount pathname; the saved return target is mounted exactly once.' }, native_flow: { description: 'Pending native handoff id from `/api/auth/oidc/native/start`.' } },
    responses: { 302: { description: 'Provider authorization URL in `Location`.' }, 404: { description: 'OIDC is not configured.', contentType: 'application/json' }, 502: { description: 'Provider discovery failed.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/auth/oidc/callback', summary: 'Authorization-code callback: verifies the id_token, sets the session cookie, and redirects to `next` (or the native app).', tags: ['auth'],
    query: { state: { description: 'Opaque state issued by `/api/auth/oidc/start`.', required: true }, code: { description: 'Provider authorization code.' }, error: { description: 'Provider error code (yields 401 or a native failure redirect).' }, error_description: { description: 'Provider error detail.' } },
    responses: { 302: { description: 'Session established; `Set-Cookie` plus `Location`.' }, 400: { description: 'Missing state or code.', contentType: 'application/json' }, 401: { description: 'Provider error or claim policy rejection.', contentType: 'application/json' }, 404: { description: 'OIDC is not configured.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/chat/stream', summary: 'Live agent-turn relay (SSE). Journal-backed frames carry `id: <stream_id>:<seq>`; resume with `after_event_id`, `after_seq`, or `Last-Event-ID`. A replay that reaches frames the journal does not hold ends with an `apperror` of `type: interrupted`, sent without an id: reload the saved transcript.', tags: ['chat'],
    query: { stream_id: { description: 'Stream returned by `/api/chat/start`.', required: true }, session_id: { description: 'Session that owns the stream; the journal lookup then reads only that session.' }, after_event_id: { description: 'Resume cursor (`<stream_id>:<seq>`).' }, after_seq: { description: 'Numeric resume cursor.' }, replay: { description: '`1` replays the journal from the start.' }, tail: { description: '`1` attaches a live run at its live tail: the buffered output frames are skipped (the session detail\'s persisted rows hold them when `transcript_seq` is null), and its prompts, status and outcome still arrive. The output streamed since the last `tool` frame, which those rows may not hold yet, arrives with them, each run of `reasoning` or `token` deltas merged into one frame that carries its last delta\'s id. Attaching leaves the buffer as it is, so every client starts from the same frames (TAL-3607). A finished run replays its journal as without it; a `Last-Event-ID` resume outranks it.' } },
    responses: { 200: { description: 'Event stream; ends after `stream_end`, `cancel`, `apperror`, or `error`.', contentType: 'text/event-stream' }, 400: { description: '`tail=1` combined with `after_seq`, `after_event_id`, or `replay`.', contentType: 'application/json' }, 404: { description: 'No live stream and no journal.', contentType: 'application/json' }, 503: { description: 'Client stream limit reached (`condition: client_stream_limit`).', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/session/stream', summary: 'Persistent per-session channel (`initial`, `server_turn_started`, `session-updated`, `bg_task_complete`, `talk_checkin`, `speech_failed`). Spoken wakeups set `voice_turn: true` and include the `turn_id` to play.', tags: ['chat'],
    query: { session_id: { description: 'Session to follow.', required: true }, known_revision: { description: 'The `revision` of the transcript the client shows (TAL-3607). `session-updated` follows with the new `revision` whenever the chat\'s differs, at connect and while the stream is open: a message added outside Web, a clear, an undo or an edit. A client that shows no transcript yet sends `none` and receives the current one. Without the parameter the stream reports only changes made after it opened. A running turn\'s own stream reports its rows.' }, known_count: { description: 'Older clients: the last message count the tab rendered; a higher persisted count triggers `session-updated` at connect. Ignored beside `known_revision`.' }, talk: { description: '`1` registers Talk mode presence for this connection and receives live, non-replayed `talk_checkin` events and `speech_failed` events (`SpeechFailedSchema`: `{session_id, turn_id, condition}`, TAL-3085) when a turn\'s speech stream is cut off after its audio began.' } },
    responses: { 200: { description: 'Event stream with 5 s keepalives.', contentType: 'text/event-stream' } },
  },
  {
    method: 'GET', path: '/api/sessions/events', summary: 'Global session-list invalidation stream (`initial` on every connection, then `sessions_changed`).', tags: ['sessions'],
    query: { gateway: { description: '`1` merges the gateway feed with a `stream` discriminator and an initial `gateway_status` frame.' }, push_endpoint: { description: 'TAL-2478: this browser\'s Web Push endpoint; each completion says whether Web Push delivers it there (`push_delivers`).' } },
    responses: { 200: { description: 'Event stream.', contentType: 'text/event-stream' } },
  },
  {
    method: 'GET', path: '/api/sessions/gateway/stream', summary: 'Standalone gateway-session feed: an initial `sessions_changed {sessions}` snapshot, then the watcher events, with `: keepalive` comments. `/api/sessions/events?gateway=1` carries the watcher events merged, its `initial` frame standing in for the snapshot.', tags: ['sessions'],
    query: { probe: { description: '`1` answers the stream status as JSON instead of streaming (`scope: gateway_sessions`).' } },
    responses: { 200: { description: 'Event stream, or the probe JSON with `probe=1`.', contentType: ['text/event-stream', 'application/json'] }, 404: { description: 'Agent sessions are not enabled (`show_cli_sessions`).', contentType: 'application/json' }, 503: { description: 'The gateway watcher is not running, or the client stream limit is reached.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/sessions/{session_id}/events', summary: 'Per-session run-journal relay with `Last-Event-ID` resume and `session_snapshot` fallback.', tags: ['sessions'],
    query: { after_event_id: { description: 'Resume cursor when the header is unavailable.' } },
    responses: { 200: { description: 'Event stream.', contentType: 'text/event-stream' }, 404: { description: 'Session not found.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/approval/stream', summary: 'Approval prompt stream (`initial` then `approval`).', tags: ['approval'],
    query: { session_id: { description: 'Session to follow.', required: true } },
    responses: { 200: { description: 'Event stream.', contentType: 'text/event-stream' } },
  },
  {
    method: 'GET', path: '/api/clarify/stream', summary: 'Clarify prompt stream (`initial` then `clarify`).', tags: ['approval'],
    query: { session_id: { description: 'Session to follow.', required: true } },
    responses: { 200: { description: 'Event stream.', contentType: 'text/event-stream' } },
  },
  {
    method: 'GET', path: '/api/file/raw', summary: 'Raw bytes of a workspace file or a session upload.', tags: ['files'],
    query: { session_id: { description: 'Session whose workspace anchors the path.', required: true }, path: { description: 'Workspace-relative path.', required: true }, download: { description: '`1` forces an attachment disposition.' }, inline: { description: '`1` serves HTML inline under a CSP sandbox.' } },
    responses: { 200: { description: 'File bytes with ETag and byte-range support.', contentType: 'application/octet-stream' }, 206: { description: 'Partial content for a satisfiable Range header.' }, 304: { description: 'ETag matched If-None-Match.' }, 404: { description: 'Path outside the workspace or missing.', contentType: 'application/json' }, 416: { description: 'Range not satisfiable.' } },
  },
  {
    method: 'GET', path: '/api/escape/file/raw', summary: 'Raw bytes of a file reached through an escape grant (TAL-263), served like `/api/file/raw` and anchored at the grant root.', tags: ['files'],
    query: { session_id: { description: 'Session the grant was minted for.', required: true }, token: { description: 'Grant from `/api/escape/authorize`.', required: true }, path: { description: 'Workspace-relative path under the granted symlink.', required: true }, download: { description: '`1` forces an attachment disposition.' }, inline: { description: '`1` serves HTML inline under a CSP sandbox.' } },
    responses: { 200: { description: 'File bytes with byte-range support, `Cache-Control: no-store`.', contentType: 'application/octet-stream' }, 206: { description: 'Partial content for a satisfiable Range header.' }, 400: { description: 'Missing session_id or token.', contentType: 'application/json' }, 403: { description: 'The grant expired, belongs to another session, or its symlink changed.', contentType: 'application/json' }, 404: { description: 'Path outside the granted symlink or missing.', contentType: 'application/json' }, 416: { description: 'Range not satisfiable.' } },
  },
  {
    method: 'GET', path: '/api/media', summary: 'Local media referenced by the chat (allow-listed roots or MEDIA: tokens).', tags: ['files'],
    query: { path: { description: 'Absolute local path.', required: true }, session_id: { description: 'Session whose assistant messages may grant the path.' }, inline: { description: '`1` allows inline audio, video, PDF, and sandboxed HTML.' } },
    responses: { 200: { description: 'Media bytes.', contentType: 'application/octet-stream' }, 206: { description: 'Partial content.' }, 304: { description: 'ETag matched.' }, 403: { description: 'Path not in an allowed location.', contentType: 'application/json' }, 404: { description: 'Not found.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/meshy/asset', summary: 'TAL-1514: bytes behind a Meshy asset grant. Each request rechecks the signed-in owner, profile generation, the reviewed plugin revision and consent, and the native inventory; local files open no-follow under their anchor, GLBs must be self-contained, remote images come only from Meshy\'s asset host without redirects.', tags: ['files'],
    query: { grant: { description: 'Opaque grant from a Meshy overview, card or details response.', required: true } },
    responses: { 200: { description: 'Model or image bytes.', contentType: ['model/gltf-binary', 'image/png', 'image/jpeg', 'image/webp'] }, 206: { description: 'Partial content.' }, 304: { description: 'ETag matched.' }, 403: { description: 'Refused before any bytes: not self-contained, a link, or too large.', contentType: 'application/json' }, 404: { description: 'Unknown, expired, revoked or foreign grant.', contentType: 'application/json' }, 502: { description: 'The remote asset redirected, failed or was not an image.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/profile/avatar', summary: 'TAL-2176, owner only: a profile\'s own `assets/avatar.{png,jpg,webp}`, the first that is a regular file, opened without following a link out of its home. Clients load the row\'s `avatar_url`, never a URL of their own.', tags: ['settings'],
    query: { name: { description: 'Profile name; isolated profile mode reads only its pinned profile.', required: true } },
    responses: { 200: { description: 'Image bytes, `Cache-Control: private, max-age=300`.', contentType: ['image/png', 'image/jpeg', 'image/webp'] }, 400: { description: 'An invalid name, or one resolving outside the profiles directory.', contentType: 'application/json' }, 403: { description: 'Not the owner, another profile in isolated profile mode, or an avatar over 2 MB.', contentType: 'application/json' }, 404: { description: 'The profile has no avatar.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/remote-image', summary: 'TAL-2199: a media tool\'s remote image, relayed so the page CSP needs no remote `img-src`. Serves only a URL the server read from a tool result and named in a result view\'s `media` URL; https on the default port, no redirects, at most 16 MB, sandboxed. Clients load the `url` they were sent, never one of their own.', tags: ['files'],
    query: { id: { description: 'Opaque relay id from a result view\'s media `url`.', required: true } },
    responses: { 200: { description: 'Image bytes, `Cache-Control: private, max-age=300`.', contentType: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'] }, 404: { description: 'An id the server never vouched for, or has forgotten since a restart.', contentType: 'application/json' }, 405: { description: 'HEAD: nothing is fetched for a request that would drop the body.', contentType: 'application/json' }, 502: { description: 'The remote host failed, redirected, or answered with no allowed image within the cap.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/folder/download', summary: 'ZIP of a workspace folder (symlinks escaping the workspace are skipped).', tags: ['files'],
    query: { session_id: { description: 'Session whose workspace anchors the path.', required: true }, path: { description: 'Workspace-relative folder.' } },
    responses: { 200: { description: 'ZIP stream.', contentType: 'application/zip' }, 404: { description: 'Folder missing.', contentType: 'application/json' }, 413: { description: 'Folder exceeds the configured size or file-count cap.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/agent-backup/download', summary: 'TAL-2661, owner only: the ready Agent-home backup archive, streamed from its private server file with single byte ranges. Clients open the status\'s `job.download_url`.', tags: ['tools'],
    query: { id: { description: 'The ready backup\'s `job.id`.', required: true } },
    responses: { 200: { description: 'ZIP attachment, `Cache-Control: no-store`.', contentType: 'application/zip' }, 206: { description: 'Partial content.' }, 403: { description: 'Not the owner, a named profile, or isolated profile mode.', contentType: 'application/json' }, 404: { description: 'No ready backup with this id; it was deleted or expired.', contentType: 'application/json' } },
  },
  {
    method: 'POST', path: '/api/agent-backup/restore/upload', summary: 'Stage a local Agent-home backup for explicit owner confirmation. Upload alone never writes to the selected Agent home.', tags: ['tools'],
    query: { name: { description: 'Archive display name.' } },
    requestBody: { contentType: 'application/zip', description: 'ZIP bytes, at most 1 GiB.' },
    responses: { 200: { description: 'AgentRestoreStatus with the staged receipt.', contentType: 'application/json' }, 403: { description: 'Not a root owner.' }, 409: { description: 'Busy or unavailable.' }, 413: { description: 'Archive exceeds the limit.' }, 415: { description: 'Expected application/zip.' } },
  },
  {
    method: 'GET', path: '/api/agent-backup/recovery', summary: 'Download the private backup taken immediately before Agent-home publication. Use the restore receipt\'s recovery_url.', tags: ['tools'],
    query: { id: { description: 'Restore receipt id.', required: true } },
    responses: { 200: { description: 'Private snapshot.', contentType: 'application/zip' }, 206: { description: 'Partial content.' }, 403: { description: 'Not a root owner.' }, 404: { description: 'Snapshot unavailable.' } },
  },
  {
    method: 'GET', path: '/api/session/export', summary: 'Transcript download as JSON, Markdown, or a self-contained HTML page.', tags: ['sessions'],
    query: { session_id: { description: 'Session to export, including a canonical chat owned by an already-running Agent gateway.', required: true }, format: { description: '`json` (default), `markdown`, or `html`. Other values retain the legacy JSON fallback.' }, theme: { description: 'HTML only: `dark` (default) or `light`.' }, palette: { description: 'HTML only: base64 JSON map of CSS variables captured from the live UI.' } },
    responses: { 200: { description: 'Attachment named `hermes-<session_id>.<ext>`.' }, 400: { description: 'Session ID is required.', contentType: 'application/json' }, 404: { description: 'Session not found in the active profile.', contentType: 'application/json' }, 409: { description: 'The canonical Agent owner is unavailable or does not support transcript export.', contentType: 'application/json' }, 413: { description: 'The owner transcript exceeds the export limit.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/kanban/events/stream', summary: 'Kanban task-event feed (SSE): `hello` then `events` batches with `id: <cursor>`; 15 s keepalive.', tags: ['automation'],
    query: { since: { description: 'Start after this event id when no valid `Last-Event-ID` header is sent; a nonnegative integer `Last-Event-ID` wins so an automatic reconnect resumes where it stopped. To rewind, open a new stream without the header. With neither valid, the stream starts at 0.' }, board: { description: 'Pin the stream to one board slug; omit to follow the active board.' } },
    responses: { 200: { description: 'Event stream.', contentType: 'text/event-stream' }, 400: { description: 'Invalid board slug.', contentType: 'application/json' }, 503: { description: 'Client stream limit reached.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/terminal/output', summary: 'Embedded terminal output (SSE): `output`, `terminal_closed`, `terminal_error` with integer ids and backlog replay from `Last-Event-ID`.', tags: ['automation'],
    query: { session_id: { description: 'Session whose terminal to attach.', required: true } },
    responses: { 200: { description: 'Event stream.', contentType: 'text/event-stream' }, 403: { description: 'Local-origin gate refused.', contentType: 'application/json' }, 404: { description: 'Terminal not running.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/extensions/{path}', summary: 'Static assets from the extension root (HTML answers with the panel sandbox CSP).', tags: ['automation'],
    responses: { 200: { description: 'Asset bytes.', contentType: 'application/octet-stream' }, 404: { description: 'Not found (never explains why).', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/agent-dashboard-plugins/{grant}/{path}', summary: 'Expiring profile/owner-bound Agent dashboard asset grants, usable without cookies. Static only; explicit Web panel opt-in; sandbox CSP, no-store, contained static types only. Disabled/unknown ids are indistinguishable.', tags: ['automation'],
    responses: { 200: { description: 'Asset bytes.', contentType: 'application/octet-stream' }, 404: { description: 'Not found.', contentType: 'application/json' } },
  },
  {
    method: 'POST', path: '/api/extensions/{id}/sidecar/{path}', summary: 'Consented extension proxy (any method); loopback bytes or an Agent-host buffered {status, headers, body} envelope. Profile/owner-bound Agent ids; stripped credentials, 10 s, 512 KiB; streams/WebSockets unsupported.', tags: ['automation'],
    responses: { 403: { description: 'Consent required or cross-origin request.', contentType: 'application/json' }, 409: { description: 'Sidecar unavailable.', contentType: 'application/json' }, 502: { description: 'Upstream failed or too large.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/screen/ws', summary: 'TAL-2380: WebSocket upgrade carrying the active profile\'s Bot Screen as raw RFB (noVNC) in binary frames. The server dials the Agent owner\'s display socket with a ticket it never sends; input reaches the screen only while this viewer holds control. Closes 4000 when another viewer takes control, 4001 when the screen stops, 4401 when the login it opened with signs out or expires, 4503 when no screen can be viewed. Closing hands control back.', tags: ['tools'],
    query: { view_id: { description: 'Client-chosen viewer id (8 to 64 of `A-Za-z0-9_-`) that `POST /api/screen/lease` names.', required: true } },
    responses: { 101: { description: 'Switching to the RFB WebSocket.' }, 400: { description: 'Missing or malformed view_id.', contentType: 'application/json' }, 403: { description: 'Cross-origin browser request.', contentType: 'application/json' }, 426: { description: 'WebSocket upgrade required.', contentType: 'application/json' }, 503: { description: 'Too many viewers or no sidecar.', contentType: 'application/json' } },
  },
  {
    method: 'POST', path: '/api/transcribe', summary: 'Speech-to-text through the Agent (multipart `file`).', tags: ['tools'],
    requestBody: { contentType: 'multipart/form-data', description: 'Field `file` (audio).' },
    responses: { 200: { description: '`{ok, transcript, filtered, no_speech, has_usable_transcript}`; `filtered` when a phrase Whisper invents on silent audio was emptied; `no_speech` when the provider ran cleanly and produced no transcript (absent from older servers: false). `has_usable_transcript` is false for empty, filtered, or explicitly silent results and may be absent on older servers.', contentType: 'application/json' }, 400: { description: 'No file or transcription failed.', contentType: 'application/json' }, 503: { description: 'Speech-to-text unavailable.', contentType: 'application/json' } },
  },
  {
    method: 'POST', path: '/api/tts', summary: 'Text-to-speech through the profile\'s configured Agent speech provider.', tags: ['tools'],
    requestBody: { contentType: 'application/json', description: '`{text, engine?, voice?, rate?, pitch?}`; `engine` defaults to the profile `tts.provider`; any other engine is refused with 400. `rate` is a percentage mapped to speed [0.5, 2]; `pitch` is validated but ignored. Voices come from Agent configuration.' },
    responses: { 200: { description: 'MP3, WAV, or FLAC audio.', contentType: ['audio/mpeg', 'audio/wav', 'audio/flac'] }, 502: { description: '`TtsFailureSchema` with `condition: tts_failed`: speech synthesis failed or returned unsupported audio; a retry may pass.', contentType: 'application/json' }, 400: { description: 'Invalid text, prosody, or engine.', contentType: 'application/json' }, 429: { description: 'Rate limited (one request per 2 s per client).', contentType: 'application/json' }, 503: { description: 'Engine not configured; `code: tts_unconfigured` when no engine is named and no `tts.provider` is set. TAL-3085: `TtsFailureSchema` with `condition: tts_quota_exceeded` or `tts_auth_failed` when the provider refuses for good (its quota is used up, or it rejects the key); retrying fails the same way.', contentType: 'application/json' } },
  },
  {
    method: 'GET', path: '/api/sessions/{session_id}/speech', summary: 'TAL-2853: the turn\'s reply spoken while it is written, through the profile\'s configured `tts.provider`. The server cuts the visible reply prose (no reasoning, no tool arguments or output) at sentence ends and writes each synthesized part in text order, so playback starts after the first sentence. A final answer the provider never streamed, sent only when the turn ends, is spoken then, once (TAL-3085). One stream per session and client: a newer request ends the older one. A client holds at most two streams across its sessions. Stopping the turn ends the stream. The `/api/tts` rate limit does not apply.', tags: ['tools'],
    query: { turn: { description: 'A completed turn\'s id (its `stream_id`): speak that whole reply. Without it, the session\'s live turn.' }, format: { description: 'TAL-3141: `mp3` (default) or `pcm`. With `pcm`, a voice that speaks over an ElevenLabs websocket streams raw PCM (`audio/pcm`); every other voice, and a websocket that failed before its audio, still answers MP3 (`audio/mpeg`), so the client plays whichever `Content-Type` names. Web Talk mode sends it when the `talk.speech_format` setting is `pcm` and the browser has AudioWorklet; the App always does. A voice turn\'s websocket opens at its admission in PCM, so a `pcm` request adopts it and an `mp3` one opens its own. Any other value is refused with 400.', enum: SpeechFormatSchema.options } },
    responses: { 200: { description: 'Chunked audio; ends with the turn. `audio/mpeg`: MP3. TAL-3141: `audio/pcm` (only for `format=pcm`): 16-bit signed little-endian PCM at `X-Audio-Sample-Rate` Hz (24000) with `X-Audio-Channels` channels (1), interleaved; a chunk may end inside a sample. TAL-3085: when synthesis fails after the audio began, the response is aborted (no clean end of the chunked body), and Talk mode connections to `/api/session/stream` receive `speech_failed` with the condition; the provider\'s message is logged privately.', contentType: ['audio/mpeg', 'audio/pcm'], headers: { 'X-Audio-Sample-Rate': 'TAL-3141: with `audio/pcm`, the sample rate in Hz (24000).', 'X-Audio-Channels': 'TAL-3141: with `audio/pcm`, the channel count (1).' } }, 204: { description: 'Nothing to speak: the reply had no speakable text, or the turn stopped, or a newer request took over before the first part.' }, 400: { description: 'Invalid `turn` or `format`, or the engine was refused.', contentType: 'application/json' }, 404: { description: 'Session not found; `code: no_live_turn` without `turn` when none is running; `code: turn_not_found` for an unknown `turn`.', contentType: 'application/json' }, 429: { description: '`code: speech_stream_limit`: the client already holds two speech streams for other sessions.', contentType: 'application/json' }, 409: { description: '`code: speech_stream_unsupported`: the provider returns audio other than MP3, which cannot be streamed; synthesize the finished reply with `POST /api/tts` instead. No audio is written.', contentType: 'application/json' }, 502: { description: '`TtsFailureSchema` with `condition: tts_failed`: speech synthesis failed before any audio.', contentType: 'application/json' }, 503: { description: 'Speech synthesis unavailable; `code: tts_unconfigured` when no `tts.provider` is set. TAL-3085: `TtsFailureSchema` with `condition: tts_quota_exceeded` or `tts_auth_failed` when the provider refused for good before any audio; an ElevenLabs dialogue stream refused that way is not retried per segment.', contentType: 'application/json' } },
  },
  {
    method: 'POST', path: '/api/csp-report', summary: 'Browser CSP report sink (public, rate limited, always 204).', tags: ['tools'],
    requestBody: { contentType: 'application/json', description: 'CSP report payload.' },
    responses: { 204: { description: 'Accepted or dropped.', contentType: 'application/json' } },
  },
  {
    method: 'POST', path: '/api/process-complete-ack', summary: 'Retired: replaced by `/api/bg-task-complete-ack`. Always 410; CSRF exempt so a tab without a token learns the new path.', tags: ['chat'],
    responses: { 410: { description: '`{error, replaced_by}`.', contentType: 'application/json', headers: { 'X-Replaced-By': 'The replacement path, `/api/bg-task-complete-ack`.' } } },
  },
  {
    method: 'POST', path: '/api/feedback/attachments', summary: 'Stage one feedback attachment for this member; reference its `attachmentId` from `/api/feedback/submit` within an hour. Bytes must match the declared type and its size limit in `FEEDBACK_ATTACHMENT_LIMITS`.', tags: ['settings'],
    requestBody: { contentType: 'multipart/form-data', description: 'Field `contentType` (one of `acceptedTypes` from `/api/feedback/options`) and one `file` part.' },
    responses: { 200: { description: '`FeedbackAttachmentStaged`: `{attachmentId, contentType, bytes}`.', contentType: 'application/json' }, 400: { description: '`{error: "invalid"}`: missing or extra file, unknown type, size over the type limit, or bytes that do not match the type.', contentType: 'application/json' }, 403: { description: '`{error: "attachments_unavailable"}`: this server may not attach this kind (not a registered Relay publisher).', contentType: 'application/json' }, 413: { description: 'Body exceeds the largest attachment limit.', contentType: 'application/json' }, 429: { description: '`{error: "rate_limited", retryAfterSeconds}`: 15 files or 100 MB already staged for this member, or the server-wide staging cap.', contentType: 'application/json' } },
  },
  {
    method: 'POST', path: '/api/upload', summary: 'Store one chat attachment in the session inbox and return a rollback receipt.', tags: ['files'],
    query: { session_id: { description: 'Target session (the multipart `session_id` field wins when present).' } },
    requestBody: { contentType: 'multipart/form-data', description: 'Fields `session_id` and `file`.' },
    responses: { 200: { description: 'Upload metadata.', contentType: 'application/json' }, 400: { description: 'No file or invalid name.', contentType: 'application/json' }, 404: { description: 'Unknown session or another profile\'s session.', contentType: 'application/json' }, 409: { description: 'Destination already exists.', contentType: 'application/json' }, 413: { description: 'Body exceeds the upload cap.', contentType: 'application/json' }, 415: { description: '`{error, code: "owner_attachment_unsupported", reason}`: a canonical owner chat takes only one complete PNG, JPEG, GIF or WebP image of at most `OWNER_IMAGE_MAX_BYTES`, named for its kind (TAL-1344).', contentType: 'application/json' } },
  },
  {
    method: 'POST', path: '/api/upload/extract', summary: 'Extract one archive (.zip, .tar, .tar.gz/.tgz, .tar.bz2/.tbz2, .tar.xz/.txz) into `<session inbox>/<stem>` and return a directory rollback receipt.', tags: ['files'],
    requestBody: { contentType: 'multipart/form-data', description: 'Fields `session_id` and `file`.' },
    responses: { 200: { description: '`{ok, extracted, files, dest, rollback_token}`.', contentType: 'application/json' }, 400: { description: 'No file, unsupported format, slip, member count over 10,000, or extracted bytes over `TALARIA_WEB_MAX_EXTRACTED_MB`.', contentType: 'application/json' }, 404: { description: 'Unknown session or another profile\'s session.', contentType: 'application/json' }, 413: { description: 'Body exceeds the upload cap.', contentType: 'application/json' }, 500: { description: 'Unreadable archive or extraction failure.', contentType: 'application/json' } },
  },
  {
    method: 'POST', path: '/api/workspace/upload', summary: 'Store files in the session workspace under `path`; archives are extracted into `path/<stem>` and removed. One file answers its object, several answer `{files, count}`.', tags: ['files'],
    requestBody: { contentType: 'multipart/form-data', description: 'Field `session_id`, optional `path`, and one or more file parts.' },
    responses: { 200: { description: 'Per-file `{filename, path, size, mime, is_image, extracted}`; an archive adds `extracted_files`/`extracted_count`, or `extract_error` when extraction failed. A `.docx`, `.xlsx` or `.pptx` file also gets a `<name>.md` copy of its preview text, reported as `sidecar` `{filename, path, size, office_format}`, or `sidecar_error` when it could not be written (the upload still succeeds).', contentType: 'application/json' }, 400: { description: 'Missing `session_id`, no files, invalid path or name, too many duplicates, or a remote workspace (`code: remote_workspace_unsupported`).', contentType: 'application/json' }, 403: { description: 'Upload target escapes the workspace.', contentType: 'application/json' }, 404: { description: 'Unknown session, another profile\'s session, or an untrusted workspace.', contentType: 'application/json' }, 409: { description: 'Destination already exists or a Git operation is running.', contentType: 'application/json' }, 413: { description: 'Body exceeds the upload cap.', contentType: 'application/json' } },
  },
]
