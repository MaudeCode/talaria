# Testing Talaria Web

Every suite owns synthetic, disposable state and never touches `~/.hermes`, a live account, a model
provider, or the network. Run commands from `web/` unless noted.

## Gates

For pull-request work, follow the root
[local validation rules](../AGENTS.md#local-validation): run only focused tests
for the changed code locally and let PR CI prove the suites it runs on the exact
head. The full-suite commands below (`scripts/check web`,
`scripts/check-web-server`, whole-package `npm test`, full
`sidecar/scripts/test.sh`, full `npm run e2e`) are for diagnosis or an explicit
owner request, not a pre-push or pre-merge requirement.

| Gate | Command | Notes |
|---|---|---|
| Contracts | `npm run typecheck -w packages/contracts && npm run lint -w packages/contracts && npm test -w packages/contracts` | schema tests, sidecar fixtures, OpenAPI snapshot, monorepo `contracts/fixtures` (publisher snapshot signing, activity scenes) |
| OpenAPI | `npm run openapi && git diff --exit-code -- ../contracts/web-api.openapi.json ../contracts/whats-new.schema.json` | the committed documents are the app↔web artifacts; the What's New schema also feeds the release-note generator |
| Server | `npm run typecheck -w packages/server && npm run lint -w packages/server && npm test -w packages/server` | Vitest with the fake sidecar, in four projects: `state-db-latency`, `built-frontend`, and `server-shared` and `server-isolated`, which split the other files by whether they mock modules |
| Sidecar | `sidecar/scripts/test.sh` | pytest against `TALARIA_WEB_AGENT_DIR`, else the active pinned Agent release, cached and reused as described below; never `~/.hermes` |
| Frontend | `cd packages/frontend && npm run i18n:gate && npm run typecheck && npm run lint && npm test && npm run build:fast` | Vitest + in-memory contract server; the build must reproduce `static/dist` |
| Browser | `../scripts/check-web-browser` (root) or `npm run e2e -w packages/frontend` | Playwright desktop + mobile against the built Node server; uses `sidecar/scripts/replay_sidecar.py` unless `TALARIA_WEB_AGENT_DIR` is set |
| Docker | `python3 scripts/check-docker.py` (root) | builds the image and smokes single/two/three-container, auto-UID, explicit-UID |
| iOS contract | `app/scripts/validate-upstream-contract` | boots the Node server on the replay sidecar and runs the HTTP/SSE probe plus Swift decoders |
| Everything | `scripts/check web` (root) | `scripts/check-web-server` + frontend gates + browser |

Message catalogs in `packages/frontend/messages/` keep their keys in sorted order, so a new key goes
at its sorted position, not at the end; the i18n gate (run by the frontend `lint`) fails otherwise.
`npm run i18n:fix -w packages/frontend` puts keys there and normalises formatting; run it after
resolving a catalog conflict.

CI (`.github/workflows/web-verify.yml`) runs the server, sidecar (one job per Agent release and
shard of its suite, each provisioned with
`scripts/check-agent-compatibility.py --skip-docker --release TAG --shard N/M`, then a join that
requires each release's shards to run every case exactly once, with the shard counts
and proof from `scripts/check-release-agent.py`), and frontend jobs selected by
`scripts/changed-components.py`. A pull request and a `main` push run the lean set (TAL-2828): the
server suite on the JSON storage backend without its latency shard, the sidecar suite on the active
Agent pin in eight shards, and only a pull request's changed Playwright specs. The daily full run
Pipeline dispatches on `main`, and a pull request labelled `full-ci`, run every storage backend, every
supported Agent release in `sidecar/agent_support.json` in five shards each, and every Playwright
shard. Its `web_sidecar` suite selects the sidecar jobs for `sidecar/`, the
contracts, the workspace build files, the Agent compatibility tooling, the CI workflows, and only the
server files the sidecar suite loads (`src/sidecar/`, `src/app.ts`, `src/runtime.ts`,
`src/tools/updates.ts`, the `local-reset.json` fixture, and the server's package and TypeScript
configuration). Other server changes skip them.
Server and Sidecar changes select the Playwright suite (`web_e2e`) without the frontend's own checks
(`web_frontend`: lint, typecheck, Vitest and build). The specs import the built server, so the
`server-checks` job typechecks them with `npm run typecheck:e2e -w packages/frontend` (TAL-3623).
Sidecar test changes skip the server job, except `sidecar/tests/fixtures/`, which server tests read.
The Sidecar shards restore the provisioned Agent by source revision and reuse the uv cache
and Sidecar test venv. Only main writes these caches. The checker honors an explicit absolute
`UV_CACHE_DIR` and otherwise uses a temporary one. Image-only verification skips the PM tools.

The frontend's lint and typecheck run in `frontend / static checks`. Its Vitest suite runs apart from them, in three
`frontend / unit tests (N/M)` shards, and the server suite runs in four.

`web-build` runs `npm run build:fast` once. The Web toolchain downloads the run's one-day artifact
and checks the contracts, server and frontend entry points before setting `TALARIA_PREBUILT_WEB=1`
for the test runners. Leave it unset locally so the runners prepare their own outputs. Only regular
server shards start MinIO. The separate server checks and latency project do not use it.

The Agent image job runs on GitHub-hosted Ubuntu when the support record, active
pin, or compatibility checker changes. It verifies added or changed release
identities and a switched active pin. If the identities are unchanged, it
checks the active pin. The job uses the same checker with `--skip-sidecar-tests`
and uploads its receipts as `agent-image-verification-*`. CI Gate requires
the selected job to pass.

A pull request's Playwright jobs follow its browser plan (`scripts/web_browser_plan.py`). A diff whose only
frontend changes are Vitest tests (`src/**/*.test.ts(x)`) starts no Playwright job. Any changed spec files under
`e2e/` that remain in the tested tree run on desktop and mobile in batches of up to ten specs. More than
40 share four larger batches, and past 96 as many as keep each to 24 specs. Each batch runs in its own
`frontend / changed e2e specs (N/M)` job (TAL-3053), which fails unless every selected file in that
batch reported test cases on both projects and no other file did. This also holds when other browser inputs
(application code, e2e helpers, fixtures, global setup, configuration, lockfiles, contracts, or server code) change in
the same pull request; a pull request or `main` push with no changed spec files starts no Playwright job, and the daily
full run, and a manual run or `full-ci` pull request whose diff reaches Playwright (`web_e2e`), run all eight shards (TAL-2828, TAL-3364, TAL-3522). `python3 ../scripts/changed-components.py --local --browser-plan` prints the plan for local changes, and
`../scripts/check-web-browser --spec=e2e/NAME.spec.ts` runs the same selection locally.

## Server tests

`packages/server/src/**/*.test.ts`, Vitest 5, Node 24.

With `TALARIA_STORAGE=json` or unset, Vitest collects every file. Other backends omit files
that call `useJsonStorage()` at the top level, including the latency project. A nested JSON
hook affects only its suite, and `useSelectedStorage()` restores the selected backend inside
a JSON file. Both kinds of mixed file still run on every backend.

The `state-db-latency` project runs `state-db-worker.test.ts` before the `server-shared` and
`server-isolated` projects, so its event-loop and health-response budgets are measured without
competing test files. The remaining files keep the configured worker limit. All server test commands
use this ordering; no tests, fixture delays, latency limits, or timeouts are reduced.

Each worker in `server-shared` reuses its module cache across files. At startup, `scripts/vitest-projects.ts`
assigns files using `vi.mock`, `vi.doMock` or `vi.resetModules` to `server-isolated` automatically, as it does for the
frontend. Restart watch mode after adding a file or changing its mock usage. After each file, `src/test/setup.ts`
restores spies, stubbed globals and environment variables, and real timers; a file resets any other process state it
changes. Full CI runs shuffle the files. Check an order from `packages/server` with
`npx vitest run --project 'server-*' --sequence.shuffle.files --sequence.seed=3648`.

- `bootTestServer({ sidecar, env, deps, ... })` (`src/test/harness.ts`) starts a real HTTP server on an
  ephemeral port with an isolated `HERMES_HOME` / `TALARIA_WEB_STATE_DIR`. `s.get`, `s.sse(path, until)`,
  and `s.rawStatus` drive it; `s.deps` exposes the runtime for stubs (`s.deps.fetch = ...`).
  Await `s.close()` for each server. The harness (including `bootOwnerAttachment`) shares the
  state.db workers until file teardown. Only shutdown tests request server ownership.
- `FakeSidecar` (`src/sidecar/fake.ts`) answers recorded fixtures and accepts per-test responders:
  `sidecar.respond('chat.start', (params, emit) => { emit({ event: 'token', data: { text: 'hi' } }); return completed(...) })`.
- Fake authenticator (P-256, CBOR) for passkeys, fake IdP (RS256 JWKS) for OIDC, fake relay via a fetch
  stub, synthetic `state.db` through `node:sqlite`, synthetic git repositories and `file://` remotes for
  git and self-update tests, `InMemoryTransport` for the MCP bin, and a fake serve command for `ctl`.
  Use `hangHostTool` for a stuck CLI probe. It checks a real subprocess timeout with a 500 ms
  deadline in place of the production 5 s.
- Focus a file with `npx vitest run src/tools/updates.test.ts`; `-t "name"` selects one case.
- Redaction work budgets use Node's `diagnostics_channel` channel `talaria.redaction.assignment-scan`.
  Each scan reports only `purpose` (`mask` or `restore`) and `characters` (input length), never transcript
  text or credentials. Tests subscribe for the synchronous call and unsubscribe in `finally`.

## Sidecar tests

The shared `sidecar/scripts/test.sh` entry point collects the suite once and routes
cases through `suite_runner.py` into three layers:

- `fast` exercises real Talaria code in-process. Boundary fakes replace Agent APIs,
  process inventory, supervisors, HTTP connections and clocks. Workers have no Agent
  paths. An audit hook rejects actual child creation and network access, including
  attempts caught by application error handling. These cases run once.
- `process` proves a named property requiring disposable real children, such as
  pipe transport, lock exclusion, signal delivery, child reaping or crash readback.
  It uses the test interpreter and synthetic Agent state, and runs once.
- `compatibility` exercises an actual supported Agent API or native contract. It
  runs against each of the three immutable supported releases and their interpreters.

Every test starts the Agent's interpreter through `start_agent`, or `run_agent` for a command that
ends by itself (sidecar `conftest.py`); `SidecarProcess`, `agent_script` and `run_store_script` use
them, and a fixture peer boots its gateway with `owner_daemon` (`fixtures/peer_phases.py`), not the
Agent's own `local_recovery_probe.daemon`. On Linux each worker keeps one helper process that loaded the Agent's libraries, and each start
is a fork of it, in its own session with the command, environment, directory and streams the test
gave (`sidecar/tests/agent_fork.py`, TAL-3652). The sidecar and the Agent modules that read a home
directory load after the fork. The helper refuses to fork when it has a second thread or when a
preloaded module read a home directory: take the named module out of `PRELOAD`. macOS, and a
container that denies `prctl(PR_SET_MM)`, always start a new interpreter. So does a command that
could load other code than the helper did: an interpreter option, a variable the interpreter or C
library reads first (`PYTHON*`, `LANG`, `LC_*`, `TZ`, `MALLOC_*`, `GLIBC_*`), another value for a
variable a preloaded module read (`PATH` is one), another Agent directory, or a directory on its
path that holds a stand-in for a preloaded module.
A worker whose helper died warns and starts new interpreters from then on.

A test that checks starting itself needs a real start. Pass `real="..."`, naming what it checks:

- the sidecar's own start and handshake (`test_handshake_reports_the_pinned_agent`)
- a process's start time or command line
- the order of the Agent's first imports, or a setting the command itself makes before one
- another Agent directory, or a broken or missing Agent
- a chosen interpreter: `SidecarProcess(python=...)`, always a real start

`sidecar/tests/process_inventory.json` is the reviewed inventory for process and
compatibility exceptions. Each family names its property, layer and exact pytest
parameter suffixes. Empty suffix means an unparameterized test; `[]` is an actual
empty-string parameter ID. Collection rejects expanded or missing reviewed cases,
Agent fixtures/markers without compatibility classification, and duplicate IDs.
New ordinary tests default to `fast`; a launch or socket operation cannot silently
make them an integration test. Mocks do not trigger OS audit events and remain allowed.

Tests own disposable homes. Every process/compatibility case retains the real
process-leak scan and runner cleanup, including cancellation, crashes and detached
children. Fast cases use prevention instead: a denied launch attempt fails the run
even if its exception is caught, so they need no per-case `ps` child. Existing
synthetic harness tests verify the leak scan preserves a sibling worker's children,
finds its own leaks, and runs after subprocess mocks unwind.

Every wait on a sidecar or on what another process records ends at one shared ceiling, `EVENT_CEILING`
(`scripts/suite_runner.py`), far beyond what a busy host needs. Use `wait_for`, `SidecarProcess`
and `run_agent` (`conftest.py`) without a deadline of your own. A sidecar that never answers, or a
command that never exits, is killed with every process it started, and a command's failure
shows what it printed. A script `run_agent` runs waits without a deadline, or under `STEP_CEILING`,
which ends first, where its own message says more.

Every detached synthetic Agent service and successor watches the original worker's
exclusive lock. Worker death releases the lock even on SIGKILL. Keep that lock
outside the checkout so a source reset cannot replace it. The runner and the shell
sweep disposable state before removal, including when the runner itself crashes.
The `leak-detached-child` test rule requires review of new session boundaries.

```bash
# Both required kinds of coverage against the active pinned Agent, provisioned in
# the shared cache when TALARIA_WEB_AGENT_DIR is unset.
TALARIA_SIDECAR_WORKERS=4 sidecar/scripts/test.sh
# No Agent or provisioning required for either of these owning-layer checks.
sidecar/scripts/test.sh --layer=fast
sidecar/scripts/test.sh --layer=process
# Narrow selectors remain serial and retain complete execution/report accounting.
sidecar/scripts/test.sh --layer=fast tests/test_agent_services.py -k worker
sidecar/scripts/test.sh --layer=process tests/test_suite_runner.py
```

The runner balances `--shard` sets and workers by
`sidecar/tests/case_durations.json`, the recorded seconds per case for each test
function, and for each parametrized case of 12 s or more; an unrecorded case weighs its layer's median. The record also holds the
seconds one start of a shared module fixture takes, under `<module>::<fixture>`. Each
worker that runs one of the fixture's cases is charged that start, so those cases stay
in one worker unless splitting them is faster (TAL-3651). Every layer's groups share
one pool of at most `TALARIA_SIDECAR_WORKERS` processes, longest estimate first,
and each worker runs exactly its listed cases. The split depends on the worker count,
so every `--shard` run uses five workers unless the variable is set. A shard runs the
cases recorded at 12 s or more first and two at a time, which keeps them inside the
30 s budget.
Refresh the record from a full active-pin run's merged report: the `testsuite`
elements of every CI `agent-compatibility-<release>-shard-<n>` artifact's
`<release>.shard-<n>.junit.xml` under one `testsuites` root. Pick a run whose shard
jobs took about the same time to build: a faster runner records its cases as cheaper.

```bash
python3 sidecar/scripts/suite_runner.py --record-durations path/to/merged.junit.xml
```

A stale record only degrades balance, never coverage.

Explicit layer selection is a focused check; PR CI runs the default active-pin
verification gate on the exact head (see the root
[local validation rules](../AGENTS.md#local-validation)). Specify
`--layer=fast` or `--layer=process` for offline focused checks locally.
Omitting the layer keeps the default compatibility request and provisions
the active Agent even when a narrow selector happens to contain no native cases.
`scripts/check-agent-compatibility.py --skip-docker --release TAG`
passes the release identity to this same entry point. The active pin runs fast,
process and compatibility work; the other supported releases run compatibility
work. In CI's `--skip-docker` matrix, shard 1 runs the Agent probe alongside
its suite and records both results. Either failure fails the shard. Image checks
still run the probe first to compare observations. All runs reap child processes.
Local runs remove disposable homes, while GitHub Actions discards them with the runner.
The default local worker budget stays capped at four. Synthetic orchestration
checks run with `python3 scripts/test-check-agent-compatibility.py` and
`python3 scripts/test-check-release-agent.py` from the repository root.

Workers preserve whole modules within a layer, own their HOME/TMPDIR/basetemp and
emit separate collection, execution and launch journals. The runner verifies that
all selected cases started exactly once and match their JUnit records before
publishing merged evidence. Missing, malformed, duplicated or partial evidence
fails, including serial selectors. Reports and worker logs remain beside the
receipt; `.coverage.json` includes selected layers, exact node IDs and audited
process/network events. Test failures still publish their truthful failing JUnit;
incomplete evidence cannot publish a successful report. Unknown pytest options
remain pytest errors.

Run compatibility checks on the selected Python >= 3.11. The Agent cache under
`$XDG_CACHE_HOME/talaria/agents` is keyed by immutable release identity and retains
its provisioned interpreter. Runs hold the cache entry while testing; retired
releases are pruned by the compatibility checker. Do not use a live Agent, account
or shared mutable Agent as test state. Fixture recording still uses
`sidecar/scripts/record-fixtures.py` for versioned RPC responses.

Attach the before/after coverage map, baseline identity, raw reports and measured
evidence to the PR. Performance evidence must compare the complete required sequence on the same host, immutable Agent
identities/interpreters, warm cache and worker budget. Include all layers and all
three release probes, repeat the sequence, and report wall runtime, cumulative
JUnit cost and instrumented process launches. Do not infer launches from names or
hide compatibility work in another job. The earlier worker-count comparison is
retained in [CI run 39075250998](https://github.com/MaudeCode/talaria/actions/runs/39075250998);
this policy changes test boundaries rather than worker count.

## Frontend tests

Both frontend build commands run `npm run check:bundle` after Vite emits
`packages/frontend/dist/client/.vite/manifest.json`. The check follows the `_app`
route's static imports and CSS, counts shared files once, and enforces the measured
1,607,194-byte baseline (main's layout when TAL-1032 rebaselined it) plus 10% headroom. Its build-output Vitest checks keep the
Markdown renderer, Pele runtime, and KaTeX runtime and stylesheet out of that
graph. Dynamic imports are excluded from the layout budget. The Markdown browser
test holds plugin requests to verify readable fallback code, then releases them
and checks diagram and formula rendering on desktop and mobile. Diagrams use
Pele behind the Streamdown adapter, with KaTeX MathML labels, live theme tokens,
and links and images disabled. The diagram browser tests cover invalid-source
fallback and SVG safety, and attach gzip bytes and Chromium main-thread task
time for 15 synthetic diagrams.
Inter ships as six unicode-range subsets that `npm run fonts:subset` builds before Vite (TAL-1709); the build-output checks
require six `@font-face` rules, a single latin preload in the shell, every subset under 140,000 bytes (latin under 120,000)
with its variation axes, and `e2e/fonts.spec.ts` checks that a cold Latin load fetches one subset and Cyrillic text adds one.
The chat route graphs also exclude xterm's runtime and stylesheet. Terminal browser
tests hold those assets to exercise the closeable loading chrome, then verify
terminal input, resize requests, and closing on desktop and mobile.

Frontend Vitest runs in jsdom. Each worker in the `shared` project reuses its module cache across files.
At startup, `scripts/vitest-projects.ts` assigns files using `vi.mock`, `vi.doMock` or `vi.resetModules`
to `isolated` automatically. Restart watch mode after adding a file or changing its mock usage.
Answer `api/endpoints` calls with `replaceEndpoints` (`src/test/endpoints.ts`), not a module mock, so the file can stay
shared: setup makes every endpoint fail by name until a test replaces it and ends the replacement after the test.
`callRealEndpoints` lets a test that answers at the transport send real requests. Setup also records calls to
`showToast` and `showErrorToast`.
Reset page state in `src/test/setup.ts` after unmount. When a file needs a fresh page, list it with a reason
in `packages/frontend/vitest.config.ts`. Check file order with `npm test -- --project shared --sequence.shuffle.files --sequence.seed=3633`
from `packages/frontend`.

CI deals the files to shards by their recorded seconds in `packages/frontend/src/test/file-times.json`; an unrecorded file
weighs the median, and a stale record only skews the balance. Refresh it on a Linux machine from `packages/frontend`:
`npm test -- --maxWorkers=4 --reporter=default --reporter=./src/test/shards.ts`.

`packages/frontend/src/**/*.test.ts(x)` run in jsdom against the in-memory contract server; `e2e/*.spec.ts`
run Playwright against the built assets and the Node server started by `e2e/server.ts`
(`HERMES_E2E_PORT`, `TALARIA_WEB_AGENT_DIR`, `TALARIA_WEB_SIDECAR_COMMAND` are honoured; without an Agent dir or
sidecar command it uses the fixture replay sidecar). See
`docs/architecture/frontend-migration.md` for the layout. An occupied e2e port (`HERMES_E2E_PORT`, default 8797, or
the next port) fails the run; set `HERMES_E2E_PORT` to a free port. The run never reuses a running server.

The replay servers leave Tasks, Decisions, Discussions, Insights usage and chat transcripts empty. For a page review
that needs data, `e2e/demo-server.ts` boots a server seeded with synthetic chats, jobs, a stock set of plugins, a
decision review and a discussion, and `e2e/demo-tour.spec.ts` checks it. The tour visits those pages, the model menu (desktop), every
Settings section (`SettingsSectionSchema`) and each Tools tab, checks each page's seeded value or heading and that
Settings has no sideways scroll, in three passes:

1. Dark, on the desktop (1280×800) and mobile (390×844) projects.
2. Duo, on the desktop project only: each page at the five iPhone Duo viewports in `DUO_VIEWPORTS`
   (`e2e/fixtures.ts`: outer portrait 382×580, outer landscape 594×368, inner portrait 669×867, inner landscape
   951×585, inner split 385×571), where `expectNoOverflow` asserts the document, and for Settings the section's
   scrolling pane, has no sideways scroll.
3. Light, on both projects, after picking Light in Settings › Appearance.

From `packages/frontend`, `TOUR_SHOTS=<dir> npx playwright test e2e/demo-tour.spec.ts` also saves a full-height
screenshot of every page: `<page>-<project>.png` (dark), `<page>-<viewport>.png` (Duo) and
`<page>-light-<project>.png` (light), where a Settings page is named `settings-<id>`.

### UI rules

The frontend `lint` ends with `node ../../../scripts/check-ui-rules.mjs --config scripts/ui-rules.json`, which counts patterns `docs/design-system.md` forbids
in non-test `.tsx` under `src/features` and `src/shell` (`src/ui` defines the primitives and is not scanned): card
containers (`card`), bracket text sizes other than 11px, 13px and 20px (`text-size`), raw checkbox, radio and range
inputs (`raw-control`), and, in `src/features/settings`, page-local `<h2>`–`<h6>` (`settings-heading`) and
`<FieldRow` outside `SettingsRows.tsx` and `SettingsGroup.tsx` (`settings-row`). TAL-2131 adds `text-success` outside
`StatusDot` and meters (`success-text`), and, under `features/settings`, `profiles`, `workspaces`, `logs` and
`connectors`, any `Badge` or `rounded-full` element with a border (`pill`) and any `<Button` outside a `<DialogFooter>`
(`word-button`). `packages/frontend/scripts/ui-rules-baseline.json` holds today's count per rule
and file. A count above it fails with each `file:line`; a count below it fails until
`node ../../../scripts/check-ui-rules.mjs --config scripts/ui-rules.json --update` lowers the baseline, which never raises a count. The only way to allow a
new instance is a hand-written entry in the baseline's `exceptions` array,
`{ "rule": "card", "file": "src/features/…/Page.tsx", "count": 1, "reason": "Why the rule does not fit here." }`;
an entry without a reason fails the check.

`src/reactCompilerCoverage.test.ts` compiles every shipped frontend source with React Compiler and fails on any
function the compiler skips; a skipped function still builds, unmemoized. Lint misses some skips, notably `try` with
`finally` and `throw` inside `try`: settle async work with `.catch`/`.finally` or move it to module scope.
`KNOWN_BAILOUTS` only shrinks, and holds the `useVirtualizer` caller alone.

## Manual checks

- UI changes: verify desktop, narrow, and mobile widths and attach before/after evidence to the PR.
- Agent-backed flows that need a provider (real chat, TTS, STT, quotas): run against isolated state
  (`HERMES_HOME=/tmp/talaria-home TALARIA_WEB_STATE_DIR=/tmp/talaria-state talaria-web --foreground`).
- Docker: `python3 scripts/check-docker.py single` needs a Docker daemon.
  Without a variant the command runs all six checks. CI builds one Web image for the five
  Compose jobs. To reuse its trusted `web-smoke` artifact locally, extract it and run
  `python3 scripts/check-docker.py --image-archive web-smoke.tar.zst single` with zstd installed.
  The two- and three-container variants also import the staged Agent and send a
  Web API chat through the sidecar to a loopback stub provider. Use
  `python3 scripts/check-docker.py two-container --agent-release v1.0.8`
  from the repository root to check an older release from `sidecar/agent_support.json`. Every variant also
  checks the runtime UID, the passwd home and a restart. The Python selector's and the entrypoint ownership
  helpers' isolated unit checks run with `python3 -m unittest discover -s scripts/lib -p 'test_*.py'`
  from `web/`; the ownership checks drive `docker_init.bash` through PATH stubs and never run `usermod`.
  `python3 ../scripts/check-docker.py agent-upgrade` checks both multi-container
  layouts on disposable named volumes (or one layout with `--layout two-container`
  or `--layout three-container`), upgrading the oldest and previous supported
  Agent images to the active pin. It verifies the CLI version, Python, unchanged
  restart reuse, interrupted-copy recovery, rollback, and preserved Hermes home data without
  building the Web image or contacting a model provider.

The compatibility checker provisions every reviewed coding-agent importer
revision from `sidecar/agent_importer.json` before starting tests, one
`<revision>/` directory each. The native contract probe then runs offline on
synthetic source/profile trees against the revision the selected Agent's catalog
pins, and a separate case fails when that catalog pins an unreviewed revision.
When supplying an Agent checkout directly to `sidecar/scripts/test.sh`, also
provide `TALARIA_WEB_IMPORTER_DIR` containing those checksum-verified
directories. The fast
`tests/test_agent_imports.py` matrix needs neither Agent nor plugin bytes.
