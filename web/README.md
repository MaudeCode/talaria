# Talaria Web

Talaria Web is the browser interface for [Hermes Agent](https://github.com/NousResearch/hermes-agent):
a TypeScript server on Node 24 that serves a React frontend, keeps your sessions and settings, and runs
the Agent through a small Python sidecar on the Agent's own virtual environment. It is one component of
the [Talaria monorepo](../README.md) next to the iOS app and the Relay.

- **Server** — `packages/server`, published as `@maudecode/talaria-web` (bins `talaria-web`, `talaria-web-mcp`).
- **Contracts** — `packages/contracts`, published as `@maudecode/talaria-web-contracts`: every route, SSE
  event, and sidecar RPC method as Zod schemas; the OpenAPI document at `../contracts/web-api.openapi.json`
  is generated from it and consumed by the iOS app.
- **Frontend** — `packages/frontend`, a TanStack Start / React SPA. CI builds it into `static/dist/`, which ships
  inside the npm package and the container image, so installs need no frontend toolchain. It is not committed.
  Its builds, `npm test` and `npm run dev` first split the committed Inter font into per-script subsets
  (`npm run fonts:subset`, into the gitignored `src/theme/fonts/generated/`).
- **Sidecar** — `sidecar/talaria_sidecar`, stdlib-only Python that wraps the Agent modules (chat turns,
  approvals, profiles, cron, kanban, skills, providers, auxiliary models, STT, `state.db` writes).

Hermes Agent itself is never forked or modified. The sidecar records the Agent revision it was tested against
in `sidecar/agent_dependency.json` and warns when the installed Agent differs. An importable Agent can still run;
individual operations report missing capabilities. Operator config and SSO remain available if Agent imports fail.

## Contents

- [Quick start](#quick-start)
- [Daemon control](#daemon-control)
- [Configuration](#configuration)
- [Docker](#docker)
- [Settings](#settings)
- [Updates](#updates)
- [MCP server](#mcp-server)
- [Development](#development)
- [Docs](#docs)

## Quick start

Requirements: Node 24 or newer, git, and a Hermes Agent checkout with its venv (the launcher can install
one for you).

```bash
npm install -g @maudecode/talaria-web
talaria-web
```

`talaria-web` loads `.env` (checkout `.env`, then `$HERMES_HOME/.env`), discovers the Agent
(`TALARIA_WEB_AGENT_DIR`, `$HERMES_HOME/hermes-agent`, a sibling `hermes-agent` checkout, `~/hermes-agent`,
`/opt/hermes`, `/usr/local/lib/hermes-agent`, or the `hermes` launcher on `PATH`), verifies the sidecar can
import the Agent on that venv, offers to install the pinned stable Agent release when none is found
(POSIX; skip with `--skip-agent-install`), starts the server detached, waits for `/health`, prints the
URL, and opens the browser. Under launchd, systemd, supervisord, or with `--foreground`, it stays attached instead.
`$HERMES_HOME/.env` is agent-writable, so the server only takes credentials from it (names ending in `_KEY`,
`_TOKEN`, or `_SECRET`), `HERMES_MODEL`, and a few tuning knobs (port, upload and session limits, bot name, default
model); it warns about the rest. Set other `TALARIA_WEB_*` settings, `HERMES_HOME`, or interpreter hooks such as
`NODE_OPTIONS` in the process environment or the checkout `.env`. The Agent still reads the whole file itself.

```text
talaria-web [port] [--host HOST] [--no-browser] [--skip-agent-install] [--foreground]
talaria-web serve [args]                            run the server in this process (supervised worker)
talaria-web ctl <start|stop|restart|status|logs>    daemon control
talaria-web-mcp                                     MCP server over the HTTP API
```

From a source checkout (for contributors; it never updates itself):

```bash
git clone --filter=blob:none --sparse --single-branch https://github.com/MaudeCode/talaria.git talaria
git -C talaria sparse-checkout set web contracts scripts app/ci
cd talaria/web
npm ci
npm run build:fast    # contracts, server, and the frontend bundle in static/dist
node packages/server/dist/bin/talaria-web.js
```

Update a checkout with `git pull`, then run `npm ci` and `npm run build:fast` again.

Without an Agent the server still starts: the UI, sessions, files, git, and settings work, while chat and
other Agent-backed routes answer `503` with `condition: sidecar_unavailable` until an Agent is installed.

> **Stopping the server.** `talaria-web ctl start` writes `~/.hermes/webui.pid` and `talaria-web ctl stop`
> stops it. A foreground run stops with Ctrl-C. A detached `talaria-web` run has no PID file: find the
> listener with `lsof -i :8787` (or `ss -tlnp`) and `kill` it.

## Daemon control

```bash
talaria-web ctl start              # background daemon, PID at ~/.hermes/webui.pid
talaria-web ctl status             # PID, uptime, bound host/port, log path, /health
talaria-web ctl logs --lines 100   # tail ~/.hermes/webui.log
talaria-web ctl restart
talaria-web ctl stop
```

`ctl start` refuses to double-start next to a running launchd job or systemd unit for the same port, warns
about a foreign process answering on the port, and respects `.env` plus inline overrides such as
`TALARIA_WEB_HOST=0.0.0.0 talaria-web ctl start`. In a linked git worktree it keeps PID, log, and state
separate per worktree and picks the first free port from `TALARIA_WEB_CTL_PORT_START`.

For frontend development against a deployed instance, set `TALARIA_WEB_DEV_PROXY=http://webui-host:8787`
in `.env` and run `talaria-web ctl start --remote`: it starts only the Vite dev server with hot reload and
proxies API and static requests to that instance. Unless that URL uses an IP address, list its hostname in the instance's
`TALARIA_WEB_ALLOWED_HOSTS`. See [docs/supervisor.md](docs/supervisor.md) for
launchd, systemd, and supervisord units and [docs/wsl-autostart.md](docs/wsl-autostart.md) for WSL2.

## Configuration

Everything is optional; discovery fills in what you leave blank. Copy `.env.example` to `.env` for a
commented template.

`HERMES_WEBUI_*` variables remain supported as deprecated aliases for `TALARIA_WEB_*` at server startup, including in `.env` files. When both forms occur in the same source, the new name wins, including an explicitly empty value. Existing checkout-file and process-environment precedence still applies. Startup logs one warning naming the aliases and their replacements, without their values.

Before adopting updated Compose templates, rename the password and allowed-host entries in the deployment `.env` to `TALARIA_WEB_PASSWORD` and `TALARIA_WEB_ALLOWED_HOSTS`. Compose interpolation does not apply the server's startup aliases. An old password key alone is not forwarded and can leave authentication disabled.

| Variable | Default | Description |
|---|---|---|
| `TALARIA_WEB_AGENT_DIR` | auto-discovered | Hermes Agent checkout the sidecar runs against |
| `TALARIA_WEB_PYTHON` | Agent venv | Interpreter override for installs without a PM environment; leave it unset for PM installs. Otherwise the PM generation recorded under the Hermes root's `installs/`, then `<agent>/venv` or `.venv` for older installs |
| `TALARIA_WEB_HOST` | `127.0.0.1` | Bind address (`0.0.0.0` for all IPv4, `::` for all IPv6) |
| `TALARIA_WEB_PORT` | `8787` | Port |
| `HERMES_HOME` | `~/.hermes` | Hermes state base directory |
| `HERMES_DATA_DIR_SUFFIX` | empty | Literal suffix for the default Agent home, e.g. `-desktop` selects `~/.hermes-desktop` or `%LOCALAPPDATA%\hermes-desktop` on Windows; ignored when `HERMES_HOME` is explicit |
| `HERMES_CONFIG_PATH` | `$HERMES_HOME/config.yaml` | Hermes config file; the sidecar reads and writes this exact path (a symlink is updated through its target) |
| `TALARIA_WEB_STATE_DIR` | `$HERMES_HOME/webui` | Sessions, settings, auth records, journals, shares |
| `TALARIA_WEB_DEFAULT_WORKSPACE` | `~/workspace` | Default workspace |
| `TALARIA_WEB_CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | Claude Code transcripts listed read-only when **Show Claude Code sessions** is on |
| `TALARIA_WEB_DEFAULT_MODEL` | provider default | Optional model override |
| `TALARIA_WEB_PASSWORD` | unset | Enables password authentication (required when binding beyond loopback) |
| `TALARIA_WEB_ALLOW_UNAUTHENTICATED` | unset | `1` lets the server listen beyond loopback with no sign-in method (password, passkey, OIDC or trusted auth header). Without it the server refuses to start there and exits with code 78; with it, it starts and logs a warning. The shipped Compose files set it because they publish the port on `127.0.0.1` only |
| `TALARIA_WEB_PASSKEY` | unset | Passkey availability flag (also `webui_passkey_enabled` in `config.yaml`). Off hides passkey sign-in and registration but keeps authentication on while a passkey is registered; to sign in again, turn it back on, or set `TALARIA_WEB_PASSWORD` and restart |
| `TALARIA_WEB_TLS_CERT` / `TALARIA_WEB_TLS_KEY` | unset | Serve HTTPS directly (TLS 1.2+). Set both or neither. Direct TLS fails closed: with only one set, or a certificate or key that cannot be read or does not match, the server refuses to start (exit code 78) instead of serving plain HTTP |
| `TALARIA_WEB_TRUSTED_PROXY_CIDRS`, `TALARIA_WEB_TRUST_FORWARDED_FOR`, `TALARIA_WEB_TRUST_FORWARDED_HOST`, `TALARIA_WEB_TRUST_FORWARDED_PROTO` | unset | Reverse-proxy trust |
| `TALARIA_WEB_ALLOWED_ORIGINS` | unset | Extra browser origins accepted by the same-origin check; their hostnames also pass the Host check |
| `TALARIA_WEB_ALLOWED_HOSTS` | unset | Comma-separated hostnames the server answers to besides `localhost`, IP addresses and `TALARIA_WEB_HOST`; any other `Host` gets `421` (DNS-rebinding guard). List your public name behind a reverse proxy or Tailscale Serve |
| `TALARIA_WEB_CSP_CONNECT_EXTRA` / `TALARIA_WEB_CSP_FRAME_EXTRA` | unset | Extra CSP `connect-src` / `frame-src` origins |
| `TALARIA_WEB_TRUSTED_AUTH_HEADER`, `TALARIA_WEB_TRUSTED_GROUPS_HEADER`, `TALARIA_WEB_GROUP_PROFILE_MAP`, `TALARIA_WEB_TRUSTED_AUTH_LOGOUT_URL` | unset | Trusted-header authentication behind an authenticating proxy, accepted only from a proxy listed in `TALARIA_WEB_TRUSTED_PROXY_CIDRS` ([docs](docs/remote-access.md#trusted-header-sign-in)) |
| `TALARIA_WEB_OIDC_OWNER_CLAIM` / `TALARIA_WEB_OIDC_OWNER_VALUES` | unset | OIDC owner policy for operator-only routes |
| `TALARIA_WEB_OIDC_TOKEN_AUTH_METHOD` | `auto` | OIDC token-endpoint client authentication: `client_secret_basic`, `client_secret_post`, or `auto` (form body unless discovery advertises only Basic); also `webui_oidc.token_auth_method` |
| `TALARIA_WEB_PERSON_ISOLATION` | unset | With OIDC sign-in, each person sees only the sessions they created. Sessions no person owns (from before, a non-OIDC login, or the Agent) reach owners only. Pair each device again with a Relay that supports device enrollment to receive its person's activity. Profile memory, skills, files and scheduled tasks stay shared; bind people to separate profiles for those |
| `TALARIA_WEB_SESSION_TTL`, `TALARIA_WEB_SESSION_SLIDING`, `TALARIA_WEB_SECURE`, `TALARIA_WEB_COOKIE_NAME`, `TALARIA_WEB_PROFILE_COOKIE_NAME` | 30 d, on, auto | Login cookie policy |
| `TALARIA_WEB_GATEWAY_BASE_URL` / `TALARIA_WEB_GATEWAY_API_KEY` | `http://127.0.0.1:8642` | Hermes gateway API used by health probes and the gateway chat backend |
| `TALARIA_WEB_MAX_UPLOAD_MB`, `TALARIA_WEB_FOLDER_ZIP_MAX_MB`, `TALARIA_WEB_FOLDER_ZIP_MAX_FILES` | 20, 1024, 50000 | Upload and folder-download limits; the folder archive is plain ZIP32, so the last two are clamped to 4000 MB and 65535 entries |
| `TALARIA_WEB_MAX_EXTRACTED_MB` | 10 × upload limit | Total bytes one archive upload may extract (zip, tar, gzip, bzip2, xz); archives also stop at 10,000 files |
| `TALARIA_WEB_MAX_SSE_CLIENTS` | 8 per client | Concurrent stream cap per client identity |
| `TALARIA_WEB_EXTENSION_DIR`, `TALARIA_WEB_EXTENSION_MANIFEST` | unset | Local extensions ([docs](docs/EXTENSIONS.md)) |
| `TALARIA_WEB_PLUGINS_DIR` | `$HERMES_HOME/plugins` | Dashboard plugins (`<name>/dashboard/manifest.json`), each off until enabled under `dashboard_plugins` in settings.json ([docs](docs/architecture/extension-migration-guide.md#8-dashboard-plugins)) |
| `TALARIA_WEB_EXTERNAL_NOTES_SOURCES` | unset | Notes drawer sources; Joplin search and preview read `JOPLIN_URL` (default `http://127.0.0.1:41184`) and `JOPLIN_TOKEN` from the `joplin` MCP server's `env`, then the environment; `webui_notes_folders: [{ name, path }]` in config.yaml adds each Markdown folder (an Obsidian vault or Logseq graph) as source `folder:<name>`, reading every `*.md` outside dot directories and `logseq/bak` |
| `WIKI_PATH` | `~/wiki` | LLM wiki root for `/api/wiki/*`; also read from the profile `.env`, then `skills.config.wiki.path` or `wiki.path` in config.yaml |
| `TALARIA_WEB_LOG_FILE`, `TALARIA_WEB_LOG_MAX_BYTES` | detached log, 32 MiB | Size-bounded server log |
| `TALARIA_WEB_RUN_JOURNAL_RETENTION_DAYS`, `TALARIA_WEB_RUN_JOURNAL_KEEP_RECENT`, `TALARIA_WEB_RUN_JOURNAL_RETENTION_MAX_RUNS_PER_SESSION`, `TALARIA_WEB_RUN_JOURNAL_RETENTION_MAX_BYTES_PER_SESSION`, `TALARIA_WEB_RUN_JOURNAL_ARCHIVE_MAX_BYTES`, `TALARIA_WEB_RUN_JOURNAL_FSYNC` | 14, 3, 40, 256 MiB, 2 GiB, auto | Run journal archival |
| `TALARIA_WEB_SESSIONS_MAX` | 100 | Session cache size (prefer `webui.sessions_cache_max` in `config.yaml`) |
| `TALARIA_WEB_FOREGROUND` | auto | Force attached mode (supervisors are auto-detected) |
| `TALARIA_WEB_PRESERVE_ENV`, `TALARIA_WEB_NO_DOTENV` | unset | `.env` precedence controls |
| `TALARIA_WEB_SIDECAR_COMMAND` | unset | Replace the sidecar spawn command (test fixtures only) |
| `TALARIA_RELEASE_TOKEN` | unset | GitHub token with Contents read for private release lookups ([docs](docs/talaria-updates.md)) |

Public authentication request bodies are limited to 64 KiB, including chunked requests;
larger bodies receive HTTP 413. Authenticated routes retain their existing limits.
Access logs include `forwarded_for` only when `TALARIA_WEB_TRUST_FORWARDED_FOR` is enabled,
the connection comes from a trusted proxy (loopback included), and `X-Forwarded-For` resolves
to a valid, normalized client address; `X-Real-IP` is never used. A forwarded header that is
not recorded sets `forwarded_for_ignored: true` instead. See
[Behind a reverse proxy](docs/remote-access.md#behind-a-reverse-proxy).

Login, passkey, native OIDC start, and TTS limits key on a forwarded client only when
`TALARIA_WEB_TRUST_FORWARDED_FOR` is enabled and the proxy's socket address is listed in
`TALARIA_WEB_TRUSTED_PROXY_CIDRS`; loopback is not trusted implicitly for these limits. A
same-host proxy lists `127.0.0.1/32` (and `::1/128`), which trusts every local client the
same way, SSH tunnels included. The proxy must append the client to `X-Forwarded-For` and
overwrite any `X-Real-IP` it sends. A missing chain, an empty field, or an `X-Real-IP`
naming a different address counts against the proxy's own budget.

### How chat runs

Slash commands that only the Hermes CLI can run are hidden from suggestions.
Typing one shows where to run it without starting a chat. The server also refuses
these commands by name or alias if a client has an outdated command catalog.
If the Agent command registry cannot be loaded, slash-command sends are unavailable;
ordinary text is unaffected. Absolute file paths remain plain text, including
paths that begin with a command name. Unknown slash words still pass through as
text when the registry is available. Brackets in command hints mark optional arguments.

`/reasoning hide` hides reasoning in Web and iOS streams, saved-history views,
activity details and exports. `/reasoning show` restores it. Stored reasoning and
the generic running indicator remain available. The Web-specific display setting
takes precedence over the global setting, including quoted boolean values.

On a new chat, **Earlier conversations** selects up to five retained conversations
in the active profile. The chat stores their accepted search pointers and titles,
without copying transcripts. The Agent can consult them with `session_search`.
Unavailable, retired, deleted, or changed source identities refuse creation so
you can select again. References inherit source-history privacy requirements.
References are available for ordinary chats; diagnostic modes refuse them.

In Kanban, use **Board actions → Pin board** to keep a board beside the board
switcher. Click a pinned tab to switch boards. Drag a tab, press Alt+Left/Right
while it has focus, or use its menu to reorder pins without switching. Pins are
saved per profile on the Web server and shared across browsers.

In the Web sidebar, drag a conversation onto **Pinned** to pin it, or from Pinned
onto an ordinary date group to unpin it. Empty drop targets appear while dragging;
collapsed groups still accept drops. The conversation menu provides the same actions
with keyboard and touch access.

Talaria-created chats run `run_agent.AIAgent` in-process on the Agent venv, reading the profile's
`HERMES_HOME` config. Existing canonical Agent conversations use their original gateway owner when it
offers the authenticated `hermes-gateway-v1` session protocol. Opening or leaving a conversation never
starts, restarts, or stops that owner. An unavailable or incompatible owner keeps the conversation
read-only; Talaria never starts a second Agent for it.

Owner conversations support text follow-ups, canonical approvals and clarifications, Stop, queued-input
cancellation, editing and steering when the owner allows them, and explicit recovery of an unknown execution. Retry returns unknown work to the composer
for review; it does not execute it. Model and workspace changes use the owner's revision and generation
fences. File uploads and direct-worker-only controls are unavailable on this connection. A native CLI
turn using a whole clarification batch remains read-only because the owner cannot replay that pending
request to a new viewer; continue it in its native client. Secure setup and sudo passwords are not
tunneled through Web. Dedicated profile owners use native private-control tickets rather than the
retired HTTP gateway URL/key settings. Profiles served by a shared multiplexer can use canonical
sessions when the owner's exact boot revision has passed Talaria's profile-isolation contract.
Unverified owners remain read-only. Diagnostic fresh chats still require a dedicated owner.

To use an external OpenAI-compatible endpoint as a model, add it in **Settings → Providers**.

Chat prompts omit the session ID by default so new chats can share the provider's prompt cache.
If a skill needs its own session ID, set `webui.pass_session_id: true` in the profile's `config.yaml`.
The ID is then appended after the shared prompt, including on background turns. Values `true`,
`yes`, `on`, and `1` enable it, case-insensitively; other or missing values leave it off.

Ordinary sends use fresh, confirmed model-catalog evidence for automatic model repair. A cold, stale,
or unavailable catalog keeps the selected model and provider while discovery refreshes in the
background. Concurrent picker and repair refreshes share discovery for the same profile and source
generation. Explicit model configuration changes retain their validation.

Settings → Models → **Speed** lists the tiers the installed Agent supports
for the default model and its endpoint. Fast and Ultrafast may cost more. The
setting applies only to turns on that default model; unsupported routes show no
speed control.

The composer's session toolsets control lists the profile's toolsets and marks unavailable choices.
Use **Use profile defaults** to remove the session override. An operator's `agent.disabled_toolsets`
always applies, including to saved overrides, cached chat Agents, and manual compression. Catalog
availability is read from the server; a failed catalog load leaves selection disabled.

Settings → Tools → **MCP Servers → Cost policy** shows declared tool estimates,
per-chat limits and whether each value comes from native config or a portable package.
These are declared estimates, not vendor bills. Edit one native policy field at a time;
**Use inherited/default** removes that key, while zero explicitly disables a limit and
an empty tool-cost object clears the table. Package-only declarations are read-only;
an existing native server override can change or inherit package values. Edits reject
stale config and preserve transport, trust and unrelated settings. Saving does not
reload a runtime or change another owner's frozen policy. Use the existing
**Reload MCP** command explicitly for the profile; the inspector does not claim that
saved policy is active. The Agent owns budget enforcement and approvals.
Reload MCP reconciles the profile's servers with its config through the Agent's reconciler: an
unchanged server keeps its connection, a tool filter or other view setting applies to the live
session, and only edited, removed, failed or parked servers restart. Other profiles are untouched.

A server a plugin package declares has no config.yaml entry, so its row's switch and **Tool filter**
write the profile's `plugins.mcp_tools.<name>` through the Agent's own writers, then reconcile that
profile's live MCP servers. A filter survives turning the server off and on. A managed install, an
administrator-pinned `plugins.mcp_tools.<name>` or a session without owner authority shows the row
read-only; an Agent without these writers keeps package rows read-only.

The first MCP discovery for a profile waits for its tools before chat starts. Later turns wait at most
two seconds for discovery, then use the registered tools while connections finish in the background.
The composer shows a notice while that turn is waiting for more tools.

Settings → Tools → Plugins shows available updates from the Agent's last stored plugin check, without
fetching on each visit. Update applies the revision through the Agent's security scan. A caution
verdict requires confirmation for that profile, installation, revision and scan result. Changed or
expired confirmation requires a fresh review; a dangerous verdict blocks the update. New dependency consent
continues in `hermes plugins update` in a terminal. Older Agents without cached update support
show no update controls.

A catalog install behind its reviewed pin shows Update too, in Plugins and in **Catalog**. A pin that
adds tools, hooks, dependencies or host capabilities requires confirmation for that profile,
installation, pin and addition; an install held on another commit with `--ref` stays where it is.
Every update holds the Agent's one-updater lock, so a concurrent update is refused with nothing changed.

On Agents from v0.23.0, **Update all** checks the active profile's plugins and moves each one the Agent
can move unattended. A row that needs review or was skipped changed nothing, and that plugin's own
Update walks the review. **Auto-update** sets `plugins.auto_apply` for the active profile only. It
applies in that profile's gateway on its check interval, so the row says when no gateway is running or
checks are off. With it on, Agent Importers can move past the pin Talaria reviewed; profile import then
reports itself unavailable until the install is back on a reviewed pin.

**Catalog** in Settings → Tools → Plugins browses the Agent's bounded, cached reviewed catalog by name,
description, tier or category. Details show the source, reviewed pin, requirements and installed
identity. **Install disabled** previews the exact staged tree, then asks the server owner to confirm.
Confirmation expires or becomes invalid when the profile, entry, pin or tree changes. The native
Agent scan and package admission still apply. Installation never replaces an existing plugin,
enables it, approves dependencies, grants host capabilities or permits a sidecar proxy. Native
Desktop contributions are unverified and do not run in Talaria. A lost acknowledgment refreshes
the installed identity without replaying the install. Agents without this native boundary show an
update requirement.

Skills → a skill → **Saved revisions** inspects history from the enabled, consented,
reviewed Hermetic backend. It shows real saved revisions, known provenance and a text
comparison. Missing, ambiguous or unverifiable history stays unavailable. Inspection
does not create history, migrate plugin data, run saved checks or change a skill.
**Replay saved checks** sends the skill's saved cases against two saved revisions after you
confirm the exact revisions, cases, provider and budget. Replays need an OpenRouter main
model, which enforces the per-call price ceiling. Planned tool calls are scored, never run.
You can cancel a replay; its results stay in the panel.

Select text within a chat message, then choose **Quote selection** to append it as a Markdown quote
to the current draft. The action keeps the draft, attachments and cursor, and never sends a message.
Quoting stops active dictation so later speech results cannot replace the quote.
Selections over 16,000 characters are left to the browser selection menu.

Editing the draft during dictation keeps your changes. Further speech results from that recording
leave the draft alone, and you can still stop the recording with the microphone button.
When live dictation finishes without usable speech, any temporary transcript gives way to the draft
you started with. Edits you made during the recording stay in place.

Automatic read-aloud claims each watched reply once across tabs on the same browser origin and app mount,
account, profile, and session. The browser retains the last 1024 automatic attempts, including interrupted
attempts. If coordination storage is unavailable, automatic playback stays quiet; **Read aloud** remains
available. Opening saved history does not start automatic playback.

Deliberately archiving a stored Talaria chat notifies its profile plugins through the Agent's
`on_session_delete` hook with `reason=archive`, after the local archive commits. Repeated archive
requests, unarchive and automatic cleanup send no event. This notification preserves the chat,
approvals and Agent database; plugin failures do not undo the archive. Older Agents without the
emitter retain the existing archive behavior.

Opening or refreshing the Connectors tab in Settings → Tools never provisions a Nous identity or refreshes credentials.
Without an identity, Agents with a public catalog let you browse apps; older Agents offer sign-in.
Rules stay off and read-only until the portal returns them. Sign in or choose **Connect** to authorize
account setup; after signing in through the Agent, refresh the page to load that account.
For a guest with connected apps, Hermes may schedule a sign-in offer. **Not now**
keeps its native backoff, and the offer stays available across reloads until handled.
A connected-app sighting may set Hermes' existing guest flag; it never creates or
refreshes credentials. Sign-in starts only when chosen, and its account and app
transfer result stays readable until **Continue**.

The Memory page shows each file as formatted Markdown; **Edit** opens its text in an editor, and **Save** or
**Cancel** returns to the formatted view. Project context is read-only. If configuration disables Memory or User profile,
that store cannot be edited or saved. An open draft stays available to copy or cancel.
The page also offers **Preview compaction** for saved Memory and User profile entries. It uses the configured
Compression auxiliary model, shows the source, proposal and diff, and saves only after **Apply compaction**.
The preview expires after 30 minutes and is bound to the profile and saved revision. A changed source requires a
new preview; a refusal keeps the review visible. Secret-bearing and explicitly protected entries stay unchanged
and never enter the model request. Because memory files do not record per-entry history privacy metadata,
compaction requires an auxiliary route that enforces both no-training and zero-retention restrictions.
An unavailable or incompatible route reports an error without saving. SOUL and project context remain outside compaction.

### Remote access

Bind to loopback and use an SSH tunnel or Tailscale, or set `TALARIA_WEB_HOST=0.0.0.0` with
`TALARIA_WEB_PASSWORD`. A non-loopback bind with no sign-in method refuses to start unless
`TALARIA_WEB_ALLOW_UNAUTHENTICATED=1` accepts the risk. See [docs/remote-access.md](docs/remote-access.md).

## Docker

```bash
cd web
cp .env.docker.example .env          # optional; set UID/GID on macOS
docker compose up -d
open http://localhost:8787
```

The image is `ghcr.io/maudecode/talaria-web` (`node:24-slim` plus git, curl, rsync, OpenSSH, and a Python
runtime for the Agent venv). At startup the entrypoint aligns the container user with your mounted
`~/.hermes`, stages the Agent source found under `~/.hermes/hermes-agent` (or the shared
`hermes-agent-src` volume in the two- and three-container variants), builds the sidecar's Agent venv, and
starts the server. `docker-compose.two-container.yml` and `docker-compose.three-container.yml` add the
Agent gateway and the dashboard. Details, GPU images, and failure modes: [docs/docker.md](docs/docker.md).

## Settings

The App's Default Model and Auxiliary Models pickers use the same catalog controls: provider and Favorites filters,
collapsible provider sections, model stars, and Hide/Unhide with Show Hidden for recovery. Stars and hidden models
belong to the active server profile; collapse choices stay on the device. Hiding a model changes the picker list and
never changes the saved default or auxiliary selection.

`GET /api/models/picker` computes the filtered groups, provider choices, counts and preference flags. The complete
`GET /api/models` catalog remains compatible with existing consumers. The picker writes through the existing
`/api/models/favorite` and guarded `/api/models/favorites/import`, and `/api/models/hidden`. An expected `profile`
on a preference write refuses a stale picker after a profile switch. The additive `model_hidden_by_profile` settings
map shares the favorites store's queued, revision-checked writer and is never exposed by `/api/settings`. Both preference lists are capped at 200 models per profile. The server's `favorite_models` projection supplies starred order and saved custom rows to the native composer, which uses the same optimistic preference writer as Settings.


Settings lists its sections in three groups, by what a change affects, in the order of `SETTINGS_SECTION_GROUPS`
in `packages/contracts/src/settings-sections.ts`:

- **Interface** (this interface): Appearance, Chat, Navigation, Notifications, Speech
- **Profile** (the active profile): Models, Providers, Tools
- **Server** (every profile): Profiles, Spaces, Extensions, Access, System, Logs, About

Each section opens at `/settings/<id>`, its name in lowercase, except Spaces at `/settings/workspaces`. Older
Settings links, and those to the former top-level Profiles, Spaces and Logs pages, redirect to the section that
replaced them.

## Updates

Settings → System checks for updates on the **Stable** (completed release sets) or **Experimental** (each passing
`main` commit, published to GHCR) channel. A direct global npm installation installs the exact package in a completed
Stable release or the verified Experimental artifact, then restarts once active work drains and embedded terminals
close. Changing the channel switches the installation on its next update, in either direction. Update checks run at
startup and every five minutes; enable **Automatically apply Web updates** to apply them. Source checkouts are for
contributors and report a manual update: update them with git. Containers remain manual image replacements. Details:
[docs/talaria-updates.md](docs/talaria-updates.md).
The Notifications bell keeps a bounded server-owned history of update progress and results across Web
restarts. Talaria Web and the iPhone app render the same records, including required acknowledgement and
links back to System settings.

## MCP server

`talaria-web-mcp` exposes the same seven session tools as before over the Model Context Protocol, talking to
a running Web instance through its HTTP API (`TALARIA_WEB_URL`, `TALARIA_WEB_PASSWORD`).

## Development

```bash
cd web
npm ci
npm run build -w packages/contracts
npm run typecheck && npm run lint && npm test      # contracts, server, frontend
npm run openapi                                    # regenerate ../contracts/web-api.openapi.json
sidecar/scripts/test.sh                            # sidecar pytest against the pinned Agent
npm run e2e -w packages/frontend                   # Playwright against the built server
```

`scripts/check web` at the repository root runs the full gate (`scripts/check-web-server`,
frontend checks, and `scripts/check-web-browser`, which uses the fixture replay sidecar so no Agent is
needed). See [TESTING.md](TESTING.md) and [ARCHITECTURE.md](ARCHITECTURE.md). Talaria is not accepting
outside contributions; see the [contribution policy](../CONTRIBUTING.md).

## Docs

- [docs/onboarding.md](docs/onboarding.md) — first run and provider setup
- [docs/troubleshooting.md](docs/troubleshooting.md) — diagnostics
- [docs/supervisor.md](docs/supervisor.md) — launchd, systemd, supervisord
- [docs/docker.md](docs/docker.md) — container reference
- [docs/talaria-updates.md](docs/talaria-updates.md) — release channels, provenance, migration
- [docs/EXTENSIONS.md](docs/EXTENSIONS.md) — extension platform
- [docs/architecture/](docs/architecture/) — contract package, sidecar RPC, frontend layout
- [docs/rfcs/](docs/rfcs/) — state and streaming contracts
- [docs/CONTRACTS.md](docs/CONTRACTS.md) — index of subsystem contracts
- [docs/security-model.md](docs/security-model.md) — who may do what, and where each rule is enforced

## Repo

Talaria Web began as a fork of Hermes WebUI; [NOTICE](NOTICE) keeps the upstream MIT attribution.
Licensed under the MIT license (see the repository root).

Session storage defaults to the existing JSON format. `TALARIA_STORAGE=sqlite` keeps sessions, documents and run
journals in one database, `talaria.db` in the Web state directory. To move an existing install, stop the server and run
`talaria-web storage copy --from json --to sqlite`: it copies and verifies everything, leaves the JSON files untouched,
and prints the `TALARIA_STORAGE` value to set. Other values fail startup.

`TALARIA_STORAGE=postgres` keeps the same data in a Postgres database instead. Set `TALARIA_STORAGE_URL` to a
`postgres://` connection string (TLS through its `sslmode` parameter); `TALARIA_STORAGE_SCHEMA` (default `talaria`)
names the schema its tables live in, and `TALARIA_STORAGE_POOL_MAX` (default 10) caps its connections. Session search
needs the `pg_trgm` extension: Talaria Web creates it when its role may, and otherwise names the one statement an
administrator must run. Startup fails, never falling back to JSON, when the database cannot be reached; the URL's
password never appears in logs or errors. `talaria-web storage copy --from json --to postgres` moves an install onto it
the same way. One Talaria Web server per database: two servers sharing one would not lose writes, but could run
conflicting turns.

`TALARIA_STORAGE=jsonl` keeps each session as plain files under `sessions-jsonl/<session id>/` in the Web state
directory: a `meta.json` and an append-only `messages.jsonl` (one message per line) with its offset index, so `cat`,
`jq` and `grep` still read every chat. Drafts, settings and run journals stay in the JSON files. `talaria-web storage
copy --from json --to jsonl` moves an install onto it.

Chat attachments stay in `<state dir>/attachments` by default (`TALARIA_BLOB_STORAGE=local`). To keep them in an
S3-compatible bucket (AWS S3, MinIO, a NAS S3 endpoint), set `TALARIA_BLOB_STORAGE=s3` with
`TALARIA_BLOB_S3_BUCKET`, plus `TALARIA_BLOB_S3_ENDPOINT` for a non-AWS service, an optional
`TALARIA_BLOB_S3_PREFIX`, and `TALARIA_BLOB_S3_FORCE_PATH_STYLE` (default `true`). Credentials and region come from the
standard `AWS_*` environment or the AWS credential chain. Files the Agent reads are downloaded to
`<state dir>/blob-cache`, capped by `TALARIA_BLOB_CACHE_MAX_MB` (default 2048). An unknown store or an unreachable
bucket stops startup. To move existing attachments, stop the server and run
`talaria-web storage copy-blobs --from local --to s3`. The command verifies copied objects and skips matching
ones. If it cannot list or read the source, it exits with an error. Restore access and rerun the same command
to resume. The command never deletes the source.

Server owners use Settings → Models → **Auxiliary Models → Delegation** to select Default or an
available registered mode and edit named model/profile routes and their default.
Unavailable saved modes show the Agent's recovery reason and **Restore Default**.
The fixed-model picker is available only when the Agent says that mode uses it.
Each auxiliary task also takes a reasoning effort: the page offers only the levels the server reports for the
task's route, and a model change keeps a supported effort, steps it down, or clears it.
Profile routes explicitly lend that profile's credentials, SOUL, skills and
terminal policy. Installing or enabling an absent backend remains a separate,
explicit Plugins action. **Reset All** also restores the saved Default mode.
