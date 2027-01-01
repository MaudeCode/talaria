# Talaria Web instructions

This file is the shared entry point for AI assistants working on the Talaria
Web component of the Talaria monorepo. Keep it project-specific and safe to publish. Do not put personal
machine setup, private network details, credentials, tokens, or local-only
workflow notes here.

Commands and component paths below are relative to `web/`. Shared policy is in
`../AGENTS.md`; workflows live in `../.github/workflows/web-*.yml`.
The root tracker/release-note rules also apply to Web changes.

## Read first

Before making changes, read:

1. `README.md`
2. `docs/CONTRACTS.md`

For architecture, testing, or setup work, also read the matching reference:

- `ARCHITECTURE.md` for design constraints and current module layout
- `TESTING.md` for local verification commands and manual test guidance
- `docs/onboarding.md` for first-run onboarding behavior
- `docs/troubleshooting.md` for diagnostic flows
- `docs/rfcs/README.md` for larger RFCs and state/durability contracts
- `docs/security-model.md` before touching auth, path handling, uploads,
  streaming, or environment handling

For UI or UX work, read `../docs/design-system.md` first (every hub, list,
settings and detail page: plain rows, no cards, the Insights pages as the
reference; §11 to §13 for where a setting or page goes, Settings rows and
menus), then `docs/UIUX-GUIDE.md` and `DESIGN.md` before changing layout,
interaction flow, themes, chat rendering, or composer chrome.

## Onboarding and reinstall support

If the task involves install, reinstall, bootstrap, first-run onboarding,
provider setup, local model server setup, Docker onboarding, WSL onboarding, or
support for a failed first run, read `docs/onboarding-agent-checklist.md`
before running commands or inspecting logs.

Follow that checklist's safety rules:

- use isolated `HERMES_HOME` and `TALARIA_WEB_STATE_DIR` for trials unless the
  human explicitly asks to use real state
- do not delete or overwrite a real `~/.hermes` directory without explicit
  approval
- do not print API keys, OAuth tokens, cookies, full `.env` files, full
  `auth.json` files, or password hashes
- collect non-secret status and log evidence before recommending a fix

## Contribution style

- Keep one logical change per PR; split unrelated refactors or cleanup.
- Add message keys at their sorted position in every `packages/frontend/messages/` catalog;
  `npm run i18n:fix -w packages/frontend` sorts them, including after a catalog conflict.
- Read `docs/CONTRACTS.md` and the linked contract/RFC for the touched
  subsystem before editing.
- Follow the root [local validation rules](../AGENTS.md#local-validation):
  run only the tests your change adds or changes and the test files covering the
  changed code locally, and let PR CI prove the whole suite on the exact head.
  Full-suite commands in `TESTING.md` (`npm test -w packages/server`,
  `npm run e2e -w packages/frontend`, `sidecar/scripts/test.sh`) remain for
  diagnosis or an explicit owner request. The sidecar suite uses the active
  pinned Agent release from a shared cache; `TALARIA_WEB_AGENT_DIR` points it at
  a checkout.
- The server is TypeScript on Node 24 and never imports Hermes Agent code; everything
  that needs Agent Python goes through the stdlib-only sidecar (`sidecar/talaria_sidecar`)
  and its versioned RPC in `packages/contracts`. Do not fork, patch, or vendor the Agent.
  One owner-approved exception (TAL-2655): `providers.fallback_check` answers
  `CredentialPool.select` with the Agent's own `choose` inside its read only, because the
  Agent's static fallback check would otherwise count and rotate the pool; remove it once
  the Agent's check stops selecting. Add no other runtime replacement of Agent code.
- Every route, SSE event, and sidecar method is defined once in `packages/contracts`;
  regenerate `../contracts/web-api.openapi.json` with `npm run openapi` and keep it committed.
- Follow root server-owned state (`../AGENTS.md`): the frontend renders contract fields;
  derivations go in `packages/server` and ship through `packages/contracts`.
- Persisted state stays readable by the current Stable release, because users switch
  channels in either direction (TAL-343). Changes on `main` to `settings.json`, the
  project store, or the workspace store are additive. Rename or remove a persisted key
  or file only after a Stable release reads the new form.
- Stored data stays readable when the newest Stable minor release or either of the two before it wrote it
  (TAL-2998). Delete a migration or old-format reader once every release that wrote that format is older than those
  three. Two kinds stay regardless: a reader that lazily reads long-lived user content a client can still open
  (session files, journals, drafts, projects), and an auth reader whose removal would widen access or lock the owner
  out. Dropping an old record that only forces one sign-in is allowed. A new reader names, in a comment beside it, the
  last release that wrote the old format. Writes the current Stable reads stay under the rule above.
- Do not add third-party dependencies, build tools, frameworks, or long-lived processes
  without clear justification and a rollback story.
- Update docs when changing setup, onboarding, runtime behavior, architecture,
  testing guidance, or user-facing workflows.
- Put UI explanations in a `HelpTip`, not visible sub-text; see "Typography and content" in
  `docs/UIUX-GUIDE.md`.
- New UI with item actions (rows, cards, chips, tiles, messages, file entries) must ship a
  right-click and long-press menu through `ContextMenu`; see "Context menus" in `docs/UIUX-GUIDE.md`.
- UI changes run `npm run lint -w packages/frontend` (its UI rules check is in `TESTING.md`), lower
  `packages/frontend/scripts/ui-rules-baseline.json` with `--update` when they remove a violation, and attach the
  demo tour's screenshots (`TOUR_SHOTS`) of the pages they touch.
- For UI or UX changes, include before/after evidence in the PR description
  (uploaded attachments, never committed files) and test relevant desktop,
  narrow, and mobile states.
- For behavior changes, add or update automated tests where practical and list
  the manual verification performed.
- For runtime, streaming, recovery, replay, compression, or sidebar metadata
  changes, name the state layer being mutated and prove the relevant invariant.
- Treat auth, path handling, uploads, streaming, and environment handling as
  high-risk: read `docs/security-model.md` first, keep it true in the same
  change, say so in the PR body and explain how the change was verified.
- For Docker build changes in `docker_init.bash`, mirror directory exclusions
  in both the `rsync` and `cp -a` paths — `/opt/hermes` may contain subdirectories
  with restricted permissions (e.g. `.playwright/`).

## Test boundaries

Run behavior matrices in-process against the real Talaria decision/state-machine
code, with fakes for Agent APIs, process inventory, supervisor commands and clocks.
Reuse `supervised_inventory`, `backend_stop`, `gateway_successor`, `FakeSidecar`
and `bootTestServer`. Use events or controlled clocks for deadlines. Keep each
matrix at its owning layer; higher layers assert their own routing and contracts.

Retain a real process only for a named property that fakes plus contract checks
cannot establish, such as actual lock exclusion, signal delivery, child reaping,
crash readback or supported-Agent API behavior. Review its exact cases and reason
in `sidecar/tests/process_inventory.json`; expanding a parameter set requires the
same justification. A different parameter combination alone is insufficient.
Pure Talaria behavior runs once, without Agent imports, process launches or network
access. Only actual supported-Agent compatibility work runs per supported release.

Record a fixture of real Agent output with a committed generator, and re-record it from a supported release when
the support window drops the one it names. `sidecar/scripts/record-fixtures.py` records the sidecar RPC fixtures,
`packages/server/src/test/fixtures/generate-*.py` the server's state.db fixtures, and
`sidecar/tests/fixtures/record_gateway_owner_events.py` the owner event stream in `gateway-owner-events.json`.
Two venvs take part. `sidecar/.venv`, which `sidecar/scripts/test.sh` creates in the worktree, holds only pytest and
runs the recorder. The Agent runs in its own venv in the shared cache, `~/.cache/talaria/agents/<tag>/.venv` (under
`$XDG_CACHE_HOME` when set), which `scripts/check-agent-compatibility.py` provisions and reuses. From the repository
root, after `sidecar/scripts/test.sh` has run once:
`python3 scripts/check-agent-compatibility.py --skip-docker --skip-sidecar-tests --command web/sidecar/.venv/bin/python web/sidecar/tests/fixtures/record_gateway_owner_events.py`.

Use `sidecar/scripts/test.sh` with focused selectors (for example
`--layer=fast tests/test_<module>.py`) for local sidecar validation per the root
[local validation rules](../AGENTS.md#local-validation), keeping the full
`sidecar/scripts/test.sh` run for diagnosis or an explicit owner request, and
the shared compatibility/release entry points for their full gates. Collection,
layer routing, launch policy and exact execution accounting belong in
`suite_runner.py`, not workflow-specific selectors. See `TESTING.md`; attach the
before/after coverage map and measured evidence to the PR.

## Before you open a PR — the change guidelines

These habits get a change merged in one review round instead of several:

1. **Fix the class, not the instance.** A bug usually has siblings — other call sites, backends,
   companion endpoints, layouts, exit paths. Find them all and fix the shared chokepoint, or name
   the ones you left out of scope.
2. **Trace one authoritative value end-to-end** (`input → normalize → decision → action → persist →
   cleanup`); the code that *decides* and the code that *acts* must use the same resolved value.
3. **When you can't confirm something, fail closed and say so.** Never take the permissive branch on
   uncertainty; never report a failure as success. "Unknown" is not "allowed."
4. **Enumerate the state-space before editing** — entry point, backend, item count (0/1/many), every
   lifecycle exit (success/error/cancel/replace/teardown), auth on/off, concurrency, hostile input —
   and cover each or mark it out of scope. Most redo rounds are one un-considered dimension.
5. **Assume inputs and check-then-use gaps are adversarial** — validate at the point of use (hold a
   handle, don't re-resolve a path), scope caches by complete identity, handle crafted input.
6. **A test must fail before your fix and pass after it.** Assert observable behavior, not a source
   string or a mock of the thing under test; use multiple items if selection is what's being tested.
7. **Name the owner of every piece of state and prove it's released on every exit** (success, error,
   cancel, replace, shrink, teardown) — not just the happy path.
8. **Fallbacks/defaults are contracts — extend the mechanism, don't copy it.** Editing N parallel
   blocks identically means you missed a chokepoint (e.g. new copy goes in the `en` locale only).
9. **The diff is the task and nothing else.** Extras go in the PR description, not the diff; run the
   affected + neighboring tests before opening.
10. **A visible control costs attention on every visit** — place it by frequency of use and by where
    mainstream chat apps put the equivalent, not by where your diff already is; verify with
    before/after images at desktop and narrow widths.

Show the work in the PR body: the siblings you found, proof the test failed before the fix, the
verification run, before/after images for visible changes, and an explicit list of what you could
not verify.

## Local state and secrets

Talaria Web can read and write real agent state, sessions, workspaces,
credentials, and cron data. Treat local validation as potentially destructive
unless you have confirmed the active state directories.

Prefer isolated trial state for experiments:

```bash
HERMES_HOME=/tmp/talaria-web-agent-home \
TALARIA_WEB_STATE_DIR=/tmp/talaria-web-agent-state \
TALARIA_WEB_PORT=8789 \
node packages/server/dist/bin/talaria-web.js --foreground --no-browser
```

Do not include private machine instructions in this tracked file. Use a
git-ignored local note for personal workflow details.
