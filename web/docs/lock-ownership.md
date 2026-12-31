# State ownership and serialization

The TypeScript server runs on one event loop. There are no threads and no
process-wide mutexes; serialization is expressed as promise chains, single-flight
caches, and coalescing queues. This document names the owner of each piece of
mutable state and the rule that keeps its on-disk transaction atomic, so a
change that adds an `await` inside one of these sections knows what it is
holding open.

Three rules apply everywhere:

1. **A file transaction never yields between read and write.** Read-modify-write
   sequences on JSON state run synchronously (`readFileSync`, mutate, atomic
   `writeFileSync` + `rename`), so no other request can interleave. Where a
   subprocess or network call belongs inside the transaction (git, the sidecar,
   the relay), the owner below holds a promise-based lock instead.
2. **Cross-process coordination goes through files**: `.tmp.<pid>` atomic
   writes, `.bak` shrink guards, the per-profile `.session_cleanup.lock` (taken
   by the sidecar around `state.db` session deletion), and one run-journal file
   per stream.
3. **A failed local write returns or logs an explicit degraded result** and
   never falls back to another profile's state. Auth session persistence stays the
   documented availability exception: a failed `.sessions.json` replace is logged
   and the signed session remains valid in memory until restart.

| State owner | Serialization | I/O kept inside and why |
|---|---|---|
| Agent configuration (`config.yaml`, `.env`) | `AgentConfig` read cache keyed on mtime/size; writes are synchronous atomic replaces that preserve mode/uid/gid | A stale snapshot is never published as a write baseline. |
| Settings (`settings.json`) | `SettingsStore` synchronous load/save with the allowlist and migrations | Defaults, migration, and the atomic write happen in one call. |
| Sessions (`sessions/<sid>.json`) | Per-session promise lock in `SessionStore`; the LRU evicts only clean persisted sessions | Mutation runs under the session lock; `save()` serializes writes per session and checks the loaded revision. The JSON backend stages and fsyncs the replacement (and any shrink backup) off the event loop, then rechecks the revision and renames both without an intervening await; storage close drains staged writes. The index writer receives a row snapshot and serializes index updates. |
| Session index (`_index.json`) | Coalescing writer: saves that commit while a batch is pending or being written publish rows into one follow-up batch, one rewrite per batch; `save()` returns once the session file is written, without awaiting the batch | Index readers wait for the pending batch and retry rows a failed batch left queued; while that retry fails they get an error (unreadable index), never a stale index. A failed rewrite is logged. |
| Tombstones (orphans, deleted sessions) | Synchronous read-modify-atomic-write per mutation | Bounded files; no await inside. |
| Drafts (`sessions/_drafts`) | Monotonic `_draft_version` compare-and-write under the per-session lock; session deletion removes the draft with its owner | Stale versions are rejected, not merged. A failed draft delete answers an error, never success; empty-session cleanup rechecks disk and cache under the session lock and removes drafts whose owner is gone. |
| Run and turn journals | Per-journal append queue; retention in the hygiene ticker | Append order per `(session, stream)` is preserved; shard release follows pid liveness. |
| Chat runs | `StreamRegistry` (`STREAMS`/`ACTIVE_RUNS` equivalent) plus per-session serialization in `TurnRunner` | One active turn per session; cancel and steer resolve through the registry, never through the sidecar alone. |
| Queued messages (`message_queue` in the session record) | Changes run under the per-session lock; `MessageQueues` sends one chat's messages one at a time | The save that admits a turn takes its message out of the queue. A marker document per chat with messages waiting lets a restarted server find them. |
| Pending approvals and clarify questions | `PendingPrompts` queues per session | Submit/resolve are synchronous; SSE fan-out happens after the queue mutation. |
| Auth sessions, login attempts | In-memory tables are authoritative; one write-behind writer per file (one write in flight, later requests coalesce into a single follow-up of the newest table); orderly shutdown and restart await `flushPersistence()`; logout awaits `revokeSession()` so a revocation is on disk before it is acknowledged | Rate-limit decisions read and update the table in one synchronous call; a slow fsync never blocks a request. |
| Passkey challenges | Synchronous read-modify-atomic-write per mutation | Bounded file; no await inside. |
| Shares | The existing per-session lifecycle lock covers create, refresh and revoke, coordinating with session deletion and empty-session cleanup | Resolve and reread the session inside the lock. Persist token ownership before publishing readable snapshot bytes; revoke the snapshot before clearing ownership. A revoked token is never reused. The public read takes no lock: it serves a snapshot only while unrevoked and while its persisted source session exists. |
| Extension state, sidecar tokens | Synchronous read-modify-atomic-write per mutation | Token minting happens before the manifest commit. |
| Provider caches (catalog, quotas, cost snapshots, OAuth flows) | Single-flight promises keyed on identity; cost snapshots use the per-provider lock file | A cold catalog build is shared by concurrent readers. |
| Profiles | Process-global active profile; profile list cache with TTL; per-profile skills-stats cache | A switch clears dependent caches before publishing the new profile. |
| Workspace git | Per-repository promise lock in `GitRunner`; status cache guards only the in-memory payload | Checkout, stage, commit, fetch, pull, push hold the repository lock across the subprocess. |
| Relay pairing and publisher | `RelayService.pair` serialized; `RelayPublisher` coalescing loop | Registration and publisher swap complete before the next pairing starts. |
| Gateway restart | Sidecar `gateway.restart` single-flight (the sidecar holds the lock) | Discovery, launch, and wait happen in the sidecar. |
| Self-update | `UpdateService` apply lock; restart waits for active runs and streams (bounded at 300 s) | Fetch, status, fast-forward, and stamping run under the lock; the restart is an exit code handled by the supervisor. |
| Terminals | `TerminalRegistry` (32 cap, idle reaper) | Backlog and resize are per-terminal; close-all runs at shutdown. |
| Sidecar | One `SidecarClient`; pending map keyed by request id; restart backoff | Calls made while restarting reject with `sidecar_unavailable`; streams for dead requests are dropped. |

Extension uninstall remains best-effort at the asset layer: per-file removal
errors are ignored and the manifest entry is still removed, so a successful
response can leave untracked extension files on disk; reinstall or
administrator cleanup is the recovery path.
