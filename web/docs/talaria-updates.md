# Talaria Web updates

Talaria Web offers the **Stable**, **Nightly** and **Experimental** update channels
and the existing Update button. The server sends the list as `update_channels` in settings. **Check for updates** polls at startup and every
five minutes while the server is running. **Automatically apply Web updates** is
opt-in and requires update checks to be enabled. It applies only Web updates and
retries blocked or failed attempts on the next check. Existing chats and manual cron
jobs finish first, and open embedded terminals must be closed before an update;
new chats receive a retry response while files are changing or restart is pending.

Web saves an available update and its pending Relay destinations together. It retries
unacknowledged destinations using the same notice ID. After a restart, it waits
for an update check to confirm that the saved version is still available. An update
that is withdrawn, installed, or replaced clears its pending delivery.

When an update you start in Settings is blocked only by this server's own running chats, it offers **Update anyway**
with the number of chats (TAL-1629). The apply response carries `interrupt_confirmation` (`token`, `runs`,
`expires_at`); sending the same update again with `interrupt_token` saves those chats as interrupted, with their
partial replies, through the shutdown drain's stop path, then installs and restarts. The token is good once, for two
minutes, for the same operator, profile, channel, version and release. A chat it did not name, a changed release, or
any other expired, reused or unknown token refuses the update again with fresh consent. Open terminals, cron runs,
Gateway-owned or unknown runs are never interrupted and keep refusing; automatic updates and Agent updates never
offer it. New chats are refused from the confirmation through the restart. If an interrupted chat cannot be saved,
nothing is installed and new chats are admitted again.

Those chats then continue on their own (TAL-1990). Before anything is installed, the update records each saved chat
(its session, profile and interrupted turn) in `update-continuation.json` under the Web state directory; if that
record cannot be written, nothing is installed and new chats are admitted again. Once the restarted server is up and
the Agent runtime is current, it starts one turn in each recorded chat with the prompt "Continue where you left off."
and source `update_continuation`, shown like an automatic background update rather than a message the user sent. Each
entry is removed before its turn starts, so another restart mid-resume never repeats one. A chat is skipped when it
was deleted, is read-only or already has a newer turn, and every chat is skipped when the restarted server is not on
the update's release (a rollback or a failed start). When the install fails and no restart follows, the same server
continues the chats right away.

Any other stop or restart (`talaria-web ctl restart`, launchd, systemd, Compose, or the Agent restarting Web from a
tool call) gives running chats the shutdown budget to finish, then saves the rest as interrupted. The saved row is a
Talaria activity (`web_interrupted`) that says Web stopped, or restarted for an update, and whether the chat continues. With **Continue
interrupted chats** on (Settings › Updates, owner only, off by default; `continue_interrupted_chats`),
the shutdown adds each saved chat to the same record, marked `restart`, and the next server continues it on whatever
release it runs, as a `restart_continuation` activity ("Continued after Web restart") with the same prompt and skip
rules (TAL-2270).
Only a direct global npm installation (`npm install -g @maudecode/talaria-web`) updates itself. Stable installs the
exact package in the newest completed release set; Experimental installs the verified artifact that CI publishes to
`ghcr.io/maudecode/talaria-web-experimental` for each `main` commit that changes Web or shared contracts, as soon as
its Web checks pass. A change those checks could not cover ships with the next daily full CI run that passes.
Changing the channel switches the installation on its next update, in either direction, after backing up the
persisted stores.

A source checkout is for contributors. The updater reports it as a manual update with a server-owned message and
never fetches, merges, rebuilds or restamps it: update it with `git pull`, then `npm ci` and `npm run build:fast`
(see the README). The frontend bundle in `static/dist/` is built, not committed, so a checkout that skips the build
has no UI.

Stable tags are
`web-vX.Y.Z`; experimental tags are `web-exp-vX.Y.Z`. App and Relay tags cannot
become Web's version. Public Hermes WebUI imports were retired with the TypeScript backend; there is no
upstream import feed.

For Stable, the updater reads root releases named `release-set-<commit SHA>` and their
`release-set.json` asset. Only `status: complete` manifests with matching immutable
Web references advertise an update. A tag or draft release alone is insufficient.
The publisher must make this record public to authorized readers only after all
component gates pass. Lookup failures remain unavailable, never “up to date.”

For private release lookup, set `TALARIA_RELEASE_TOKEN` in the Web process environment
to a token with **Contents: read** on this repository. This token is separate from
Agent/provider credentials. Downloads strip authorization before following the
GitHub asset redirect.
See GitHub's [release permissions](https://docs.github.com/en/rest/releases/releases#list-releases)
and [asset download API](https://docs.github.com/en/rest/releases/assets#get-a-release-asset).

An npm update stages the verified tarball beside the installed package and installs it with npm lifecycle scripts
disabled. It verifies the installed name, bins and release identity, rebuilds `node-pty` explicitly,
runs its `talaria-web self-check` (which loads the server code and native terminal binding under the running Node),
and swaps it in only if the update settings are unchanged; any failure keeps the installed package. It then
schedules a Web restart: once active work
drains and embedded terminals are closed, the server worker exits with code 75 and the
`talaria-web serve` supervisor respawns it, so the PID tracked by `ctl`, launchd,
or systemd never changes. Existing
active-run guards still apply. The compatibility `force` and `clear_lock` endpoints
use this same path for Web, so they never mutate a source checkout. Git owns its locks; the server never deletes
them. External Agent update and gateway-restart behavior stays separate. Settings
provides an independent **Update Agent** action, including when Web is current
or requires manual handling. Applying Web does not also update Agent.

**Web update channel** and **Agent update channel** are independent settings.
The existing `update_channel` remains Web-only; `agent_update_channel` defaults
to Stable (`stable`, `canary`, or `main`, advertised as `agent_update_channels`
alongside `agent_channel_selectable`, with legacy saved `experimental` values
read transparently as `main`) and is never inherited from Web. Agent Stable
selects the latest stable upstream `vX.Y.Z` release tag; Canary selects the
latest `canary.<YYYYMMDDTHHMMSSZ>-v<core>` prerelease tag; Main selects the
upstream default branch. When the installed Agent provides
`hermes_cli.update_channel.set_install_channel`, saving `agent_update_channel`
for an unsealed git checkout syncs the Agent's per-install
`update.installs.<sha16>.channel` record under `UpdateLock` through the sidecar,
falling back cleanly on older Agents without `update_channel`. Stable and Canary
never fall back to a development branch or rewind an ahead checkout. Agent Main
refreshes `origin/HEAD` from the remote using Git's native
`remote set-head --auto` after fetching. It never trusts a cached former default
or guesses a branch when that refresh fails; the check remains unavailable until
the authoritative default and its tracking ref can be resolved. Stable and Canary
release selection do not depend on this refresh. Agent
update counts are actual Git commits from the installed HEAD to the selected
target, not the number of releases. A failed count is unavailable, not zero.

Before applying an Agent revision other than the one tested with the running
Talaria release, Settings warns: "This Agent version is not officially supported
by Talaria and may cause issues." It shows the supported version/revision and
selected revision, and requires **Update anyway** to proceed. The API returns
`confirmation_required` without changing files until `confirmed_agent_revision`
matches the freshly resolved candidate. Apply, force, and lock-retry share this
check; a newly published target requires fresh confirmation. The acknowledged
immutable commit is the one installed, even if the upstream branch then moves.
The tested pin remains Talaria's official support reference. A different Agent
revision warns but can attempt operations; missing capabilities and unsafe
credential isolation still fail at use. Automatic updates still apply only to Web.

After changing Agent source, both Update and Force Update run the Agent's
`hermes_cli.venv_sync` command through the versioned sidecar RPC when that release
supplies it, using the sidecar's interpreter and launch Hermes home. Dependency
sync must succeed before the gateway
or Web restart. A sync failure reports a failed update; retrying still runs sync
even if Git already reached the target. Web records pending sync in its state
directory before changing source, so an unwritable state directory stops the
update before Git advances. For these updates, the state directory must be outside the Agent checkout,
so Force Update cannot remove it while cleaning source. Settings keeps the Agent
update action available after a failed sync
or server restart until sync succeeds. Older releases without that command keep
their existing update behavior. Chat and launcher imports never trigger lazy
dependency installation.
An already-current Agent update without pending sync remains a no-op.

After a successful Agent update, Web schedules its own restart right away, but
the messaging gateway restarts (`hermes gateway restart`) only once the gateway
has no running work: the `active_agents` count each live gateway the restart
can reach (the root host gateway and the profile's own) persists in
`gateway_state.json` is zero, or the gateway is stopped, stale, or missing. A
live gateway whose count cannot be read keeps waiting. The
apply answers `gateway_restart: "waiting_for_idle"` without waiting. Until the
gateway is idle, the update notification stays in `waiting_for_idle`, reports
the running task count, and offers **Restart now**, which restarts the gateway
immediately. That notification is the persisted record: a restarted Web
resumes the wait, at most one wait runs at a time, and another Agent update
while one waits is covered by it. When the update also restarts Web, the wait
starts in the restarted server, so Web always restarts first. No gateway restart
starts while another update changes the Agent source, and Web exits only after a
gateway restart command in flight finishes. The manual Restart in Settings →
System still restarts the gateway immediately.

A gateway restart counts as done only when the Agent answers again. Neither the
CLI's exit nor its `in_progress` status is success. The update moves to
`verifying` and the server polls two checks. First, every local gateway that was
live when the restart began (its `gateway.pid` names a running process) must be
running as a new process, with another pid or a new start time. Second, the
sidecar's `runtime.status` must report the Agent runtime compatible and not
stale. A gateway that was not running needs only the runtime check. When both
pass, the update succeeds. If they do not pass within 90 seconds, it fails with
"Hermes Agent was updated, but the gateway did not come back. Run `hermes
gateway restart` manually." The native update path restarts the gateways inside
its writer pause, so its `gateway_restart: "resumed"` result goes to
`verifying` against the gateways recorded before the update. A Web exit stops
the check early and leaves the record in `verifying`, and the restarted server
runs the check again from the start. The store saves the gateways to replace
before it saves `verifying`. A `verifying` record without them fails closed with
the manual command. On disk, `verifying` is stored as `restarting` plus a
`verifying` flag. The current Stable release counts that record as an update in
progress and marks it unknown when it starts.

**Update Agent** keeps tracked local edits in the Agent checkout. It saves them
with `git stash create` under a private `refs/talaria/autostash/<sha>` ref, never
the shared stash list, and reverts exactly that patch before fast-forwarding.
Afterwards it re-applies the patch with `git apply`, which writes all of it or
nothing. If the edits conflict with the update, the Agent files stay as the
update wrote them, with no conflict markers. The saved commit stays under its
private ref, which the user deletes once satisfied. It is also listed in
`git stash list` for convenience. The result carries `stash_conflict: true`
with inspect, re-apply, and cleanup commands. An
edit made while the update saves local changes aborts the update; nothing is
lost. While an update runs, the saved commit lives under
`refs/talaria/autostash/pending/<sha>`. If the server stops before restoring it,
the next Agent check or update finishes the job: changes already in the tree
just drop the ref, and the rest are re-applied or kept and listed as above.

API callers can provide `agent_channel` independently of Web's `channel` on
check/apply/force requests. Omitting it uses the persisted Agent setting. Cached
checks are keyed by both channels, and old clients' `channel` remains Web-only.

Matching source alone does not complete an update. If the release stamp or
running identity is still pending, update status reports `metadata_repair: true`
while keeping the real commit distance at zero. Settings offers **Finish applying this release**
until the stamp is verified and Web restarts with that identity. Modified local
stamps require manual inspection and are not overwritten.

Direct global npm installations on Stable can update automatically. The updater
requires the package root to match the global root reported by the npm executable
beside the running Node process. The registry provides the tarball URL, and the
completed release manifest provides the expected SHA-512 digest. The updater downloads
the tarball and checks its digest before installing it from disk into a temporary
global prefix. Stable targets without a digest are refused. This applies from the
first release that publishes a digest, including upgrades from earlier installations.
The packed shrinkwrap pins the production dependency graph from the Web workspace lock.
Dependencies move with the package and the existing global CLI links keep working.
Failed installation or verification preserves the previous package. The service
user needs write access to the installation directory and room for both versions;
the updater never invokes sudo. It never follows `latest` independently.
On Experimental, a direct global npm installation follows the public
`ghcr.io/maudecode/talaria-web-experimental:experimental` artifact with no token.
Nightly follows the `nightly` tag of the same package, which the daily Nightly workflow moves
forward to the newest Experimental build on that day's green `main` commit; everything below
applies to it too. Experimental and Nightly install the same artifacts, so moving between them is
an ordinary update with no backup. An installation taken from Experimental that is ahead of the
`nightly` tag stays put until Nightly passes it; when GitHub cannot order the two, the check is
unavailable rather than moving the installation back. The
updater requests an anonymous pull token and reads the manifest. It requires the
Experimental artifact type, one npm tarball layer, and revision and version
annotations. It downloads the layer only through GHCR's redirect to
`pkg-containers.githubusercontent.com` without the token, and requires the bytes to
match the layer digest. For an existing Experimental installation, GitHub must report
the annotated revision as ahead of the installed revision before it can update. The reported count is the number of retained
`sha-<commit>` build tags on the annotated revision's GitHub history back to the
installed revision, at least 1. The tarball installs into the same staged
prefix, and its baked `_release.json` must match the annotations before the rename.

Changing the channel switches an npm installation on its next update, in either
direction. A switch installs the selected channel's newest artifact regardless of
version order; within Stable the "ahead of the selected release" guard still applies.
Before a switch replaces the package, the updater copies `settings.json`,
`projects.json`, `workspaces.json`, and `last_workspace.txt` from the Web state
directory to `backups/channel-switch-<UTC timestamp>/`, keeping the newest five.
If that backup fails, the switch is aborted and the installed package is kept.

Linked, local, npx-cache, container, and mismatched-prefix packaged installs remain
manual. Containers use the immutable image digest from the completed
manifest. `/api/updates/check` decides each target's `state` (up to date, release
ready, commits behind, local changes, finish, manual, check failed, off, unknown),
`can_apply`, `installed_unverified`, `manual_link`, and `target_version`. Both clients
word the target's `availability` and use it to decide whether to offer the apply action.
They fall back to `state` and `can_apply` for servers that predate `availability`.
Manual installations link to the releases page.
Each target also carries `latest_release_tag` when known. It comes from the
selected Web release, the Stable Agent release lookup, or the Agent release tags
reachable from the Experimental branch tip. Web shows it when
`latest_release_tag_distinct` says the component's installed and target versions
do not already show it.

Validation lives in `packages/server/src/tools/updates.test.ts` and the frontend
System settings/browser tests. Source tests own their repositories, tags, worktrees, locks, and state;
browser fixtures own release responses and never install updates.

**Summarize updates with AI automatically** is on by default. After a successful
check, the server prepares a summary for each pending Web or Agent update without
blocking the check. Owners can turn it off in System settings; disabling update
checks also disables background summaries. Opening **Summarize with AI** shares
any request already in progress. Each check grows a persisted list of all pending commits or release
notes, even with automatic AI disabled. New items are folded into the previous summary in batches of
at most 100 commit subjects or 24,000 release-note characters; no pending item is dropped. Installing
an update or replacing upstream history rebuilds the list and summary. Read failures preserve the
last complete list for retry.
The list, summary sections, and summarized position survive restarts in `update-summaries.json` in the
Web state directory. Its additive target entries are ignored by older Stable versions. A fully
summarized range opens from cache; model failures leave the deterministic on-demand fallback available.
That fallback is titled **About this update**: it says the build has no changes for that target when the
resolved range is empty, lists up to three commit subjects or the release tags when the model fails, and
asks to try again later when the range cannot be read.

## Durable update notifications

Owner sessions receive server-owned notification records for Web and Agent update attempts. The server
creates one stable record per operation, persists its lifecycle across navigation and restart, and owns
read, acknowledgement, dismissal, severity, actions, destinations, and clearability. Update records are
visible across the same owner's profiles because the installation being updated is server-wide; records
for another authenticated owner remain isolated. Automatic Web updates produce server-wide owner notices.

Every completed update check also keeps one server-wide `update_available` record per target while an
installable release (`release_ready`) or newer commits (`commits_behind`) wait (TAL-2001). It names the
version, links to `settings.system`, and stays read or dismissed across repeat checks of that version; a
newer version rewrites it as unread. A failed or undecided check leaves it unchanged. A current target,
turned-off checks, an ignored Agent, or that target's succeeded update removes it. Web records are skipped
while automatic updates are on, because the automatic update reports itself.

The notification lifecycle is `applying`, `awaiting_confirmation`, `waiting_for_idle`, `restarting`,
`verifying`, `recovering`, then `succeeded`, `blocked`, `failed`, or `unknown`. A failed or blocked record, and a succeeded Agent update that kept conflicting local edits in the git stash (`stash_conflict`), keeps the apply's own explanation as `detail` (line breaks kept, bounded, cleared by the next phase); the notification center and the Updating dialog show it under the message. A restarted server marks an interrupted `applying` operation unknown unless it carries a durable Agent transaction association; that operation resumes recovery.
A `restarting` Web operation becomes succeeded only when the running release identity exactly matches the
persisted expected identity; otherwise it becomes unknown. A dropped connection never proves success.
Failed updates show a factual failure message and their available detail in the notification itself,
without a System settings destination. This public projection also corrects the generic guidance on
older saved failures without changing their stored detail or notification state.

`GET /api/update-notifications` returns the active owner's bounded history plus server-computed unread and
clear capabilities. The typed read, dismiss, clear, cancel, and action routes are idempotent. Clear all
preserves unresolved required acknowledgements. Opening a notification is distinct from acknowledgement;
only its explicit acknowledging action satisfies that requirement. Semantic destinations such as
`settings.system` are mapped by each client to its native route and never carry arbitrary URLs or code.

The browser polls this list every 2 seconds while an update is active or presents a dialog, a local update
start is unresolved, or the notification center is open. Otherwise it uses a 30-second fallback, including
when the history is empty, so externally created notices and new builds remain discoverable. Opening the
center, beginning or settling an update, notification writes, focus, reconnect, and service-worker takeover
recheck immediately. Hidden tabs do not poll in the background, and offline reads wait for reconnect.

### Updating dialog

**Update Web** and **Update Agent** in Settings > System open an **Updating** dialog for the clicked target
before the request settles; the other target's action stays available. The apply request carries the tab id,
and the server records it, with the time, on the operation it starts or rejoins. Each notification read then
returns the operation that tab started or rejoined most recently as `tab_update`, including after it is dismissed
from the notification center, and when the tab last joined it as `tab_joined_at`. A rejoin whose response is lost
changes only that time, so the dialog still recognizes its operation. Automatic
updates carry no tab and never open the dialog.

The server owns everything the dialog shows. Each update record carries `steps`, each with an id, a label, and a
`done`, `active`, `pending`, or `failed` state. A Web update lists Downloading, Checking the package, Installing
dependencies, Checking the new build, Switching over, Restarting Talaria Web, Ready. An Agent update lists Fetching,
Applying (which includes the writer pause and the gateways' drain), Syncing dependencies, Restarting Talaria Web,
Waiting for N gateway tasks (only once the gateway was busy), Restarting gateway, Agent responding. Records written
before TAL-2841 keep a single Installing step in place of the job steps. An update that finished without a restart
lists only the steps it ran, and a failure marks the step it stopped at.

The job reports each step as it starts (`UpdateOptions.onProgress`, stored by `UpdateNotificationStore.progress`), and
the record publishes (TAL-2841): each step's `started_at` and `finished_at`; the active step's one-line `detail` (the
latest npm output line, or what the Agent waits for) and its `progress` (tarball bytes against `Content-Length`, or
Git objects parsed from `git fetch --progress`); `output_tail`, the last six redacted npm and Git output lines;
`from_version`, `to_version` and `started_at`; and, while the phase is `waiting_for_idle` or `restarting`,
`restart_waiting_for`, the chats (by title), runs, terminals and scheduled tasks the Talaria Web restart waits for, or
the gateway tasks a gateway restart waits for. Progress alone reaches the document store at most every 500 ms; every
poll reads the newest value. The active step's `detail` also stands as the record's `detail` while it applies, for
clients that do not read step details. `presents_dialog` is true while an operation a tab started is in `applying`,
`restarting`, `verifying`, or `recovering`, or waits for its Web restart. Every tab that can see such a record opens the dialog,
so a deferred gateway restart reopens it in each open tab. `dialog_close` says how an open dialog closes: `none`
(the update is still running), `close` (failures), `restart_later` (the gateway wait: **Restart now** or
**Restart later**, which closes the dialog while the wait goes on in the notification center), or `auto` (a
success shows briefly, then the dialog closes). A dialog opens only for a presenting record or a Settings click,
so a closed or finished operation never reopens after a reload.

The record also publishes `finished_at`, when the operation ended (`succeeded`, `failed`, `blocked` or `unknown`): the
finish of its last step, null while it runs or waits (TAL-2843). The Web dialog renders those fields and formats only
times and sizes: `from_version → to_version` and the time from `started_at` to `finished_at` (a running time while it
is null) under its title; each finished step's duration and the active step's running time; the active
step's `detail` line, a bar for its `progress` (sizes for bytes, a percent for objects), its `restart_waiting_for`
entries as chips, and `output_tail` in a collapsed **Output** box under the active or failed step. A failed step shows
`failure_summary` with one row per `failure_reasons` entry when the server sends them, else `detail`. **Restart now**
is a symbol button named by the server's label. While reads fail, the reconnecting line names the read attempt in
progress, counted on the client since the last answer.

`waiting_for_restart` selects the waiting ring for the active step, including the wait before any blockers are listed.

When an Agent mutation fails, the same operation stays active and non-dismissible at **Attempting recovery**
through the existing coordinator's bounded retries and loaded-readiness checks. Its notification ID, baseline,
exact selected target, failed stage and original error remain durable across reconnects and server/sidecar
restarts. Native recovery receipts bind those identities under the existing checkout lock before source changes.
A completed recovery retains its outcome until the server can read it, without keeping admission closed.

Only transaction-bound evidence of the selected target, settled dependencies/local edits, ready services and
matching loaded runtime completes the requested update successfully. Restoring the baseline reports a failed
update with the recovered version and explicit rollback wording. Another whole revision, missing target
proof or a mismatched runtime never becomes update success. Exhausted recovery allows **Close** while debt
and admission restrictions remain. Old terminal attempts are immutable; orphan receipts keep their standalone
recovery notice. No second updater, process stop policy or automatic update replay is introduced.

A dropped apply response is an unknown outcome. While the read endpoint fails or the browser is offline, the
dialog keeps the last verified phase and says it is reconnecting; the 2-second poll retries, and focus or a
browser reconnection retries at once. Once the server answers, the dialog shows its record. When no record
matches, it says the outcome could not be verified and offers **Check again**, which rereads without starting
another update. The Agent confirmation dialog replaces it until **Update anyway** continues the same operation.
When a Web update the tab started has finished while the tab still runs the old bundle, its record ends on
"Talaria Web <version> is ready" with **Reload** (the `reload` action) as the only button, and the server does not
add the separate refresh notice for that tab. While a Web update is still installing or restarting, no tab that
shows its Updating dialog gets the refresh notice either, even once the new bundle is served (TAL-1622). A tab
that cannot see the update, any tab once the update fails, and other open tabs once it succeeds get the
**Refresh now** notice below, and so does the starting tab once a later Web update replaces the one it started.

## Stale Web tab refresh notice

Each frontend build stamps an exact identity into its shell (`<meta name="talaria-build">`, a hash of every
emitted client file, written by `finalize-dist`). An open tab sends that identity and a per-tab id
(sessionStorage, reused only when the same tab reloads, so a duplicated tab gets its own) with every notification check; the check runs with the notification
poll and again on focus, reconnect, and a service-worker takeover. The server compares the identity with
the shell it now serves and returns the result as `frontend_build`. A mismatch keeps one persistent
`web_refresh` record visible only to that tab: its **Refresh now** action reloads the tab without
acknowledging it, and read, dismiss, and Clear all cannot remove it. The server deletes the record once
the same tab reports the current identity. A matching build, a missing identity, or an unreadable shell
never creates a notice; iOS and other tabs never see it. Records of tabs that stop checking in expire
after an hour. The service worker answers navigations network-first, so a reload reaches the current
shell once the server is reachable; offline it falls back to the cached shell and the notice stays.

## What's New after a Web update

A stamped Web release can carry an authored announcement (`_whats_new.json`,
generated from release fragments; see `app/docs/release-notes.md`): the newest
24 announced rows reachable from the source, whatever release tags exist. The server
loads it at startup and discards a payload that is malformed or names another
component, version, or source. `GET /api/whats-new` returns that announcement
with the decision for one tab. The tab sends its `loaded_build` and the opaque
`observed` token it keeps in local storage; it never compares versions itself.

- The server answers with `observation` (store it now) or `acknowledgement` (store
  it only after the user dismisses an `eligible` announcement). A failed read and
  an unseen announcement therefore leave the stored token unchanged.
- The token lists the announcement row ids (`TAL-<n>-<entry>`) the browser has
  acknowledged, newest last, capped at the 64 most recent ids and 1024
  characters. The first observation in a browser is quiet and records every
  packaged row. After that, any packaged row the token does not list is
  presented once, whatever the release version: an Experimental build of the
  same `X.Y.Z` that packages a new row presents that row, and a release whose
  rows the browser never saw presents them later. The automatic prompt
  (`presentation`) holds only those unseen rows; `announcement` stays the full
  installed announcement. A release without new rows is quiet and keeps every
  acknowledged id, so a rollback or a release without an announcement never
  re-presents a row. A legacy `web:X.Y.Z` token acknowledges no rows.
- A tab whose loaded build is not the build the server now serves (or cannot be
  verified) neither presents nor records anything, so a stale UI never announces
  the newer UI before it refreshes.
- The tab keeps the token per Web origin and signed-in user (anonymous use has
  its own scope) and shows the dialog only after sign-in and onboarding, once no
  other dialog or menu is open, no navigation is pending, and no focused field
  holds a draft. The dialog shows four rows to a page; with more, dots and
  arrows (or the Left and Right keys) turn the page, Continue turns it until the
  last page, and "Skip, I like surprises" under it closes the dialog from any
  earlier page. Continue on the last page, the skip line, Escape and the
  backdrop close it at once and store the acknowledgement for every row; other
  tabs of the browser close their copy. Settings >
  About > What's New replays the full announcement; a replay never re-enables
  the automatic prompt.
  A failed read stays quiet and is retried at the next launch or Settings visit.
- An unreadable token counts as no observation. Tokens are only compared, never
  used as release identity. App releases have their own announcement and never
  make a Web one eligible.

Packaged installations compare version numbers only within the selected channel.
Switching between stable and experimental reports a manual update with unknown
distance, even when both tags refer to the same source.

## Failed Web startup recovery

A direct global npm self-update retains the replaced package at
`@maudecode/.talaria-web-previous` beside `talaria-web` and writes
`update-rollback.json` in the Web state directory. The existing supervisor waits
for the updated worker's HTTP listener to report ready over IPC. If that worker
exits before readiness after requesting a restart, the supervisor moves it to
`.talaria-web-failed`, restores the previous package, and starts it once. A crash
after readiness, a normal initial-start failure, or a crash of the restored
worker exits normally without another rollback. If the restored package is back
in place but the state directory cannot record the failure, the supervisor logs
the persistence error and still starts the restored worker once. State stores
are not reverted.

The marker retains the failed version, and Web update status exposes it as
`failed_update: { version, restored_version }`. Automatic updates skip that exact
version on either channel. An owner can retry it manually; its failure record
clears only when the replacement worker reports ready, which also removes the
quarantined failed package. Ordinary restarts of the restored version keep the
failure record and quarantine. Each worker reloads values owned by the Hermes
home `.env`, so a restart picks up credential rotations and removals while
preserving variables set by the operator. A newer version remains
eligible for automatic updates. The previous package stays until the next
verified package replacement, which replaces that backup. Recovery requires the
known-good supervisor to remain running through the update; an external service
restart during the package swap is outside this recovery path.
