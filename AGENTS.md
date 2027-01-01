# Talaria monorepo

Read the selected component instructions before edits: `app/AGENTS.md` for the
Apple app, `web/AGENTS.md` for Talaria Web, and `relay/AGENTS.md` for Relay.
Shared machine-readable interfaces belong in `contracts/`; cross-component
changes must validate every affected consumer. Every screen on both clients
follows `docs/design-system.md`; read it before building, changing or reviewing
UI. Run component commands from
their component directory. GitHub workflow orchestration stays at the root.

Server-owned state: clients are display-only. The Web server
(`web/packages/server` and its sidecar) computes every decision,
classification, derivation, normalization, pairing, ordering, filtering,
redaction, and computed value a client shows, and ships each one as an explicit
field defined in `web/packages/contracts`; the generated
`contracts/web-api.openapi.json` and `contracts/fixtures/` follow. Clients
render those fields. Client logic is limited to localized wording; number,
date, and unit formatting; local-date bucketing; layout, theme, animation, and
accessibility; device-local UI state (disclosure, scroll, focus, drafts);
live-stream rendering and optimistic display of the user's own writes before
the server persists a value, converging on the server field once it arrives; offline display of cached server fields; and
platform integration (notifications, Live Activities, share sheets, input).
Everything else, including anything uncertain, belongs on the server; when the
server lacks the data, add it to the server or sidecar. A change that adds or
edits client logic outside that list moves it to the server and contract in the
same change, or files a linked Kanvil ticket before merge and cites it in the
PR; reviewers treat unticketed client derivation as blocking. An old-server
fallback sits behind the contract field and is deleted once the field ships.

Optimistic writes: every user-initiated write applies its result to the display
immediately (the row disappears, the value changes, the item moves) and rolls
back to the last confirmed value with the existing error if the server refuses.
An unknown outcome (network loss, timeout, 5xx) reconciles with the server
before keeping or rolling back, and a non-idempotent write is never replayed
blind. Never show a "Pending: …" label, and never make a dialog, sheet, menu or
control wait for the response before reflecting the choice. Only writes whose
result the server must produce (generated content, job execution, uploads,
auth/OAuth, installs and updates) keep a busy state, and only on the control
that started them. A ticket that asks for immediate feedback says "optimistic
update with rollback", never "pending presentation" or "intent overlay".

Kanvil project TAL (Talaria) is the canonical tracker for all components. Add one or more scope
labels: `app`, `web`, `relay`, `tooling`, `contracts`. Use `contracts` alongside
the affected components for shared schema/protocol work; CI and agent tooling
use `tooling`. Keep work-type (`ci`, `bug`, etc.), difficulty, and readiness
labels separate. Web uses one scope label rather than frontend/backend labels.
Work only on the selected ticket and its required dependencies. Move it to In
Progress before edits, In Review after verified commits, and Done only after its
commit is verified on `main`.
Use `<type>/TAL-<number>-<slug>` branches and `<type>: <outcome> (TAL-<number>)`
commit/PR subjects, with the type chosen by the `commit-messages` skill;
an approved ticket batch may share one branch named for its lead ticket.
Keep coherent verified slices separate. Add `changelog.d/TAL-<number>.json`
following `app/docs/release-notes.md` for every tracked change.
Screenshots and other validation evidence go in the PR description as uploaded
attachments, never in git. Images are committed only as shipped or tested assets
(asset catalogs, `web/static/brand/`, App README images, snapshot-test
references); `scripts/check-committed-images.py` enforces this on every PR.

Pushing, PR publication/updates, merging, releases, deployments, TestFlight
uploads, repository administration, and archival retain explicit human gates.
The scheduled Nightly workflow (`.github/workflows/nightly.yml`) uploading its
build to TestFlight is owner-approved, not a release. So is a CI repair session
(`docs/main-ci-repair.md`) pushing its `fix/TAL-<number>-<slug>` branch,
publishing that pull request and merging it with `land` once CI Gate passes on
the exact head (owner decision, 2026-11-18); its releases and everything else
stay gated.
Use `--repo MaudeCode/talaria` with repository-scoped `gh` commands.
Preserve unrelated work and component runtime identities. Keep component
credentials isolated. Do not change live services.
Tests must own synthetic disposable state and never depend on live accounts.
Before writing, changing or fixing a test, read `docs/testing.md`: the test-audit
defect rules with Talaria's helpers, the CI test checks, and the defect loop.
When fixing a defective test, follow [step 3 of the defect loop](docs/testing.md#fixing-a-defective-test) to prevent a repeat.
Do not add third-party dependencies without approval.

Pre-push hook: run `scripts/install-git-hooks` once per clone; linked worktrees
share it. `.githooks/pre-push` then lints and typechecks the components a push
changes, and a failure rejects the push. Never bypass it with `--no-verify`; fix
what it reports. It uses each worktree's installed dependencies: `npm ci` in
`web/`; `pnpm install --frozen-lockfile` and `npm ci --prefix bridge` in `relay/`.
A Web lint or typecheck that passed reuses its pass on a later push while
nothing it reads has changed, and says `reused`; CI still runs every check.

For validation, route the actual diff with `scripts/changed-components.py`
(`--merge-base` for a PR, before/after commits for a push). Scope labels do not
select tests. Changelog-only changes require release-note validation; docs and
CI/tooling-only edits do not by themselves require XCTest. Unknown paths or an
unreadable diff select the full suite. Shared contracts select their consumers.
A pull request or `main` push runs each selected Web suite at lean depth (one
storage backend, the active Agent pin, only changed Playwright specs); a manual
run of `ci.yml`, which Pipeline dispatches daily on `main`, runs full
depth: every suite on `main`, and on another branch the suites its diff reaches
(TAL-3364). A pull request that needs full depth carries the `full-ci` label from
before its push; never dispatch a manual run beside it (TAL-3522). A `CI fast
failure` status names a failed lint, type or tooling check while `CI Gate` still
waits. A release runs no test suite: it builds and publishes (TAL-2828).

Before publishing, inspect the router's selected suites for the actual diff.
Once CI starts, compare its running jobs with that selection and the affected
components. Agents must catch unrelated suites themselves and fix the shared
router in the same PR, with regression coverage, then verify the corrected CI
run before merge.
