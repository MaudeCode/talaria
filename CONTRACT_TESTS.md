# Contract validation

App commands and source paths in this document are relative to `app/`.

Talaria's server contract is the checked-out `web/` tree in this monorepo.
Shared versions, schemas, and synthetic fixtures live in root `contracts/`.

App HTTP/SSE requests to Web and Relay, including Kanban streams and widget
refreshes, include public build metadata in `X-Talaria-Client`:
version, build number, source revision, release-set identifier and supported
contracts. The same JSON is logged once at launch in the `release` OSLog category.
It contains no account, device, server or credential data. Source/release IDs are
null for development or inconsistent stamps. External media requests omit this
header, and cross-origin redirects strip it. These diagnostics never enforce identical peer versions.

Release builds use root `scripts/stamp-release.py app --version X.Y.Z
--build-number N --source-revision SHA` before archiving. The helper stamps the
App and widget Info.plists from a clean exact checkout; the archive-version gate
still checks the App and both extensions against the selected version/build.
It also packages the release's What's New announcement in the App's Info.plist
and beside Web's `_release.json` (`contracts/whats-new.schema.json`,
`contracts/fixtures/whats-new.json`; see `docs/release-notes.md`).

## One command

From the repository root, run `scripts/check contracts`; it runs
`app/scripts/validate-upstream-contract`. From `app/`, run:

```bash
scripts/validate-upstream-contract
```

The command builds and starts the current local `web/` source, including
uncommitted edits, with test-owned home, state, workspace, password, and file
data. The fixture replay sidecar answers every Agent-backed route, so no Hermes
Agent, provider, network, or owner state is involved. It runs the live HTTP/SSE
probe and then the focused Swift contract classes against the recorded responses.

To validate an immutable monorepo revision, export its `web/` tree with:

```bash
scripts/validate-upstream-contract --ref <monorepo-tag-or-commit>
```

Logs, source identity, live fixtures, and test output remain under
`app/.codex-tmp/upstream-contract/` from the repository root. `--server-only`
runs only the HTTP/SSE half. `scripts/test-validate-upstream-contract` tests the
command.

`contracts/fixtures/live-responses.json` holds the current Web's responses to the
App. The command fails when the checked-out Web answers differently. After an
intended change, update the fixture from the repository root and commit it:

```bash
app/scripts/validate-upstream-contract --server-only --update-fixture
```

The probe replaces what varies between runs and hosts (IDs, hashes, times, the
Web version and the run directory) with fixed values of the same type and format,
chosen by field name in `scripts/upstream-contract-probe`. A new field of that
kind needs a rule there, or the next run differs. `--ref` probes another revision,
so it neither compares nor updates the fixture.

## Where it runs

`scripts/changed-components.py` selects two suites:

- `contracts`, the Linux half, for changes to root `contracts/`, the Web contracts
  package, server, sidecar and lockfile, the App networking, model and Live
  Activity sources, and the contract scripts themselves.
- `contract_decode`, the Mac half, for the same changes except those to Web's own
  source and lockfile, to the contract scripts and to the OpenAPI document
  generated from that source (TAL-3646). A change there that alters a
  response must update the fixture, which selects this suite (TAL-3626). A diff whose
  only App files are package tests the Xcode project does not compile selects it too,
  in place of `app`: the tests it reaches run without an App build (TAL-3644).

In `ci.yml`:

- The Linux `Web contract probe` job runs
  `scripts/validate-upstream-contract --server-only`, which fails when Web's
  responses differ from `contracts/fixtures/live-responses.json`.
- The App package tests (`app-tests.yml`, called by `ci.yml`) run the TalariaKit
  tests with `swift test` on macOS, including every native contract class
  (`ContractReadinessTests`, `SharedContractTests`, `APIClientAuthAndErrorTests`,
  `StreamReconnectContractTests`, and the API client and SSE classes) and
  `APIClientSessionListTests/testLiveUpstreamContractResponsesDecodeWhenSupplied`,
  which decodes that fixture. `TALARIA_LIVE_CONTRACT_RESPONSES` names another
  Web's responses to decode instead, as `scripts/validate-upstream-contract`
  does.

A release runs none of this: it builds and publishes the commit CI tested
(TAL-2828).

## Executable map

| Behavior | Executable evidence |
| :--- | :--- |
| Local Web source identity and isolated candidate export | `scripts/validate-upstream-contract` |
| Health, password auth, cookie state, unauthorized access, native-client CSRF behavior | `scripts/upstream-contract-probe` |
| Server-independent sessions, projects, workspaces, models, providers, settings, reasoning, profiles, personalities, commands, and memory response keys | `scripts/upstream-contract-probe` |
| Synthetic workspace list/file/raw-file reads | `scripts/upstream-contract-probe` |
| Disposable create, detail, status, rename, pin, archive, move, truncate, branch, delete, and cleanup | `scripts/upstream-contract-probe` |
| SSE content type and controlled `initial`/`approval` events | `scripts/upstream-contract-probe` |
| Web's responses unchanged since the App last decoded them | `contracts/fixtures/live-responses.json` through `scripts/validate-upstream-contract` |
| Live response values decoded by Talaria's real `Codable` models | `TalariaKit/Tests/TalariaKitTests/APIClientSessionListTests.swift` through `scripts/validate-upstream-contract` |
| Every app endpoint's URL path and query shape | `TalariaKit/Tests/TalariaKitTests/APIEndpointContractTests.swift` |
| Every endpoint family's HTTP method, read off the `URLRequest` the client builds | `TalariaKit/Tests/TalariaKitTests/APIClient*Tests.swift` request-interception tests |
| Auth/error decoding and native POST headers | `TalariaKit/Tests/TalariaKitTests/APIClientAuthAndErrorTests.swift` |
| Native OIDC capability, callback/state/PKCE/server binding, exchange cookies, expiry, replay, cancellation, and server isolation | `TalariaKit/Tests/TalariaKitTests/APIClientAuthAndErrorTests.swift`, `TalariaKit/Tests/TalariaKitTests/AuthManagerStateTests.swift` |
| Session status and mutation response decoding | `TalariaKit/Tests/TalariaKitTests/APIClientSessionListTests.swift`, `TalariaKit/Tests/TalariaKitTests/APIClientSessionMutationTests.swift` |
| Chat SSE parsing, heartbeats, redirects, and reconnect status | `TalariaKit/Tests/TalariaKitTests/SSEClientTests.swift`, `TalariaKit/Tests/TalariaKitTests/StreamReconnectContractTests.swift` |

Chat `warning` events display the server's `message` in the App composer without
ending the response. The latest warning remains during same-stream reconnects
and clears for a new response. Decoder and coordinator tests cover this boundary;
`StreamHostedTests.testProviderWarningsRemainVisibleWhileTheTurnContinues`
checks the real chat screen with retry and closing-diagnosis frames.

The plural provider quota endpoint is covered by the Swift contract tests
against the local Web implementation.

`Endpoint` owns only the URL, so the matrix proves path and query and nothing
else; each call site's method is asserted where that call's request is
intercepted. The SSE endpoints (`/api/chat/stream`, `/api/approval/stream`,
`/api/clarify/stream`, `/api/kanban/events/stream`) are the named exception:
`EventSource` opens them from a URL and never sets `httpMethod`, so they carry
URLSession's default GET rather than a method Talaria chooses.

Native OIDC is capability-gated. Compatible servers
report `oidc_native_handoff_enabled` and expose
`POST /api/auth/oidc/native/start`, `/exchange`, and `/cancel`. Talaria completes
that flow through `ASWebAuthenticationSession` and exact-server cookie jars.

Web exempts pre-login requests from CSRF checks. The probe requires a
cross-origin `POST /api/session/new` after login to be rejected, and verifies
that native mutations without an Origin header succeed.

`SharedContractTests`, the contracts package Vitest suite (`web/packages/contracts`), the frontend
contract suite, and `relay/tests/sharedContracts.test.ts` consume the same root
fixtures. They exercise Web publication, signed Relay HTTP ingestion, native
registration, aggregate responses, and Activity Scene decoding.

Long reply excerpts use the same optional message and scene fields in both clients. The server keeps the session-global newest settled visible answer full throughout the next running turn. A newer visible terminal answer transfers that exemption; older long replies regain their excerpts. `merge.test.ts`, `chat.test.ts`, and `range.test.ts` cover lifecycle, terminal/detail parity, state.db tails, concurrent reads and indexed pages. The shared `long_body_session` fixture covers an older collapsed reply and a newer full Markdown reply in native decoding/cache and Web presentation. Hosted App and browser transcript tests check reader anchoring and bottom-follow through settlement and late reconciliation.

## Clarification batches

Current Web servers provide ordered `steps` containing `qid`, `question`, `choices`,
and `multi_select`. The app renders these fields directly and posts `answers`
keyed by `qid`, with arrays for multi-select steps. The server shapes the Agent's
reply. The live probe captures a single-question multi-select prompt from the
replay sidecar through Web's pending endpoint and SSE stream, submits keyed answers,
and passes the pending response to the Swift decoder check.

A pending clarification without `steps` renders no prompt and is left to expire;
every supported Web server sends `steps`. Talaria submits only after collecting
each step's answer and never sends a `response` string. `ClarificationTests`
covers decoding, keyed answers, step progression, and retry retention;
`StreamHostedTests.testBatchClarificationDeliversTypedAndMultiSelectAnswers`
verifies choices, composer input, and the answer map received through the HTTP
fixture.

## Contract changes

A contract change ships as one monorepo diff that updates `contracts/`, the
producer, every affected consumer, and their checks together.

Background review states use `contracts/fixtures/background-review.json` across
contract schema tests, Web completion-row tests, and TalariaKit decoding. Server
`background-updates.test.ts` and `workers.test.ts` cover live admission, terminal
silent review, failed/unknown workers, multi-result isolation, replay, reload,
and paging. `range.test.ts` verifies off-page parent proof through indexed turns
without scanning the cached prefix. `CacheStoreTests` retains the explicit
outcomes for offline display;
`TranscriptHostedTests` exercises the existing synthetic background-update UI.

Connection operations use `contracts/fixtures/connectors.json` across the contract
schema, server `connectors.test.ts` and `gateway-owner-connections.test.ts`, Web
`ConnectorsSection.test.tsx`, and the App. TalariaKit
`ChatViewModelSendTests+ConnectionOperation` covers restore, replacement, exact move
identity, rollback and read-only reconciliation of a lost answer;
`ConnectionOperationHostedTests` renders the panel from the same example. Sidecar
`test_connectors.py` checks that the fixture's Linear launch line is the sidecar's
own masked output.

Catalog recovery authority uses `contracts/fixtures/catalog-recovery.json` in the
contract schema, native model and Web cache tests. Server
`providers/catalog-recovery.test.ts` drives real HTTP responses through synthetic
OAuth pool recovery holds, source replacement, profile/server isolation, confirmed
removal and recovery. Native provider view-model and hosted picker/quota-row tests
cover retention and unavailable wording; Web `catalog-recovery.spec.ts` covers
both responsive layouts. Sidecar admission tests keep these reads guarded.

Auxiliary model edits use the additive `auxiliary_task` query on the reasoning
read endpoint. `contracts/fixtures/reasoning-scope.json` pins its task-specific
preview envelope; contract-package tests and APIClientConfigurationTests consume
it, while server settings tests prove preview/save agreement and unchanged
persisted state. See [the Web contract](web/docs/CONTRACTS.md) for compatibility
and Auto semantics. AuxiliaryModelsTests owns the App's preservation of the
server-provided reasoning-off option and unknown older-server behavior.
