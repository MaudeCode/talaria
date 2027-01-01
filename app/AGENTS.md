# Talaria app instructions

Commands and source paths below are relative to `app/`. Root policy is in
`../AGENTS.md`; shared workflow files stay in `../.github/`.

Talaria is a native SwiftUI iPhone client for a self-hosted Talaria Web server
(`../web/`).

## Scope and workflow

- Root `../AGENTS.md` owns the Kanvil tracker, ticket states, branch and commit
  naming, release-note fragments, and publication gates. Follow it for App work.
  If selected work has no Kanvil ticket, create one before coding.
- Code, tests, configuration, and `../CONTRACT_TESTS.md` describe implemented
  behavior; app contracts are checked against the local `../web/`. `CONTEXT.md`
  defines the domain vocabulary.
- Stop and ask when selected work conflicts with product direction or an
  unresolved product question.
- Keep `main` buildable. The active `Protect main` ruleset requires pull
  requests, `CI Gate`, and verified signatures on new commits.
- Follow [release-note authoring](docs/release-notes.md) for the
  `../changelog.d/TAL-<number>.json` schema and validation command.
- Triage automated review feedback before accepting it.
- Change the Xcode project in `project.yml`, then run `scripts/generate-project`
  and commit both. Never edit `project.pbxproj` by hand. A file added to a
  target's own folder needs neither. Resolve a merge conflict in the project by
  rerunning the script. See [The Xcode project](DEVELOPMENT.md#the-xcode-project).
- Before any view change, read `../docs/design-system.md`: plain lists on the
  system background, no cards or grouped inset backgrounds, the Insights rows as
  the reference, shared components (`SidebarList`, `ProgressRailView`,
  `ProviderQuotaMetricCell`) over new ones.
- A change that moves between screens, displays, sizes or chats follows
  [Transitions](../docs/design-system.md#17-transitions-app) from design
  through review: known route before content, empty only when confirmed,
  focus, selection and draft kept, reader anchor or bottom-follow, one title
  and toolbar owner, interrupted gestures continue, a full line at the active
  text size. Check the touched cases frame by frame in the Device panel before
  review.
- Do not modify or restart the user's Hermes server, tunnel, macOS services, or
  Apple resources unless explicitly asked.

App UI rules run from the repository root with
`node scripts/check-ui-rules.mjs --config app/ci/ui-rules.json`. After removing a
counted violation, rerun with `--update` to lower `app/ci/ui-rules-baseline.json`.
It never raises counts. An approved exception is a hand-written entry in that
baseline's `exceptions` array, `{ "rule": "settings-footnote", "file":
"app/Talaria/Features/Settings/Example.swift", "count": 1, "reason": "status text" }`.
Every exception requires a non-empty reason.

## API and code rules

- For API requests, JSON decoding, SSE or streaming, and server-version
  compatibility, use `$talaria-upstream-contract`.
- Never invent API endpoints or JSON shapes; verify them against the Web
  contracts or a running server. Every decode of server data, a JSON field
  re-decoded from a `JSONValue` included, goes through
  `APIClient.responseDecoder()` (snake case converts to camel case, so a
  `…ID` or `…URL` property names its key, `sessionId`); device-persisted
  stores and the offline cache keep their own plain decoder. A server model
  ignores unknown fields, reads a missing or null optional as nil or its
  declared default (`@Default`), maps an unknown enum case to a fallback
  (`DecodingFallback`) and skips one bad list element (`@LossyArray`). It does
  not accept a wrong JSON type for a field the contract gives one type on a
  response the server validates. Hand-written coercion stays only for data
  nothing validates: SSE frames, WebSocket messages and raw handlers, fields
  typed `Json` or a `string | number` union, routes with untyped output, and
  device-persisted data.
- Follow root server-owned state (`../AGENTS.md`): views and view models render
  decoded contract fields; derivation from server data goes on the server
  through `$talaria-upstream-contract`.
- Stored data stays readable when the newest Stable minor release or the two
  before it wrote it. Delete a migration or old-format reader once the last
  release that wrote its format is older than that. Two readers stay: one that
  lazily reads long-lived user content (session files, journals, chat drafts,
  projects), and one that guards access (auth records). A share-extension
  handoff is transient, not long-lived content. A new old-format reader
  names, in a comment beside it, the last release that wrote that format. The
  offline SwiftData cache is disposable: a schema change drops its rows and the
  next load refills them, with no migration.
- Before adding code, inspect nearby callers and existing helpers. Reuse or
  consolidate behavior with multiple callers, delete obsolete code, keep files
  and types cohesive, avoid single-use abstractions, and create a Kanvil follow-up
  when necessary cleanup is too broad for the selected task.
- A screen's reads die with it. Load in `.task` or `.refreshable`; start a
  button's read (Refresh, Try Again, load more) with `ScreenReads.start` and
  apply `ownsReads(_:)`, so leaving cancels it and a newer read lands last.
  View models ignore `APIError.isCancellation`. Mutations and run actions stay
  in their own `Task`.
- Put new catalog keys at their sorted position; from the repository root run `app/ci/check-string-catalogs --fix` after edits or resolving a catalog conflict.
- Group the Settings root into Interface, Profile, Server and This iPhone.
  Put a new control in an existing section of the group its storage belongs to
  (`../docs/design-system.md` §11). Reuse the shared rows in
  `Talaria/Features/Settings/Settings*Row.swift` for their control type (§12).
  A new root category needs a distinct user-facing concern;
  a direct root action needs explicit justification as unusually important.
  User Profile (above the groups) and Apple account (first in This iPhone) are the approved root exceptions.
  Settings categories are owned by scope, in this order:

  | Group | Categories |
  | --- | --- |
  | Interface | Appearance, Chats, Navigation, Notifications, Speech |
  | Profile (active profile name) | Models, Providers, Tools |
  | Server (active server name) | Profiles, Workspaces, System, Logs |
  | This iPhone | Servers, Live Activities & widgets, Siri & Shortcuts, Data & storage, About, Developer (DEBUG) |

  Shared ids, grouping and relative order follow `contracts/fixtures/settings-sections.json`.
  About describes the installed app and is the one shared id under This iPhone.
- Automated tests must run from deterministic, isolated, test-owned state in a
  clean environment. Fixture identifiers must be synthetic, and the harness must
  create every dependency it uses. Treat reliance on pre-existing accounts,
  credentials, services, or application data as a failing test design.
- Do not commit a build or test failure caused by the change. Diagnose and report
  unrelated failures without expanding the task.

## Validation and handoff

- For XCTest and simulator validation, use `$talaria-ios-testing`.
- A UI change attaches the [screen gallery](docs/visual-references.md#screen-gallery) screenshots of each page it touches to the PR.
- For an explicitly requested physical iPhone install, run
  `scripts/run-ios-device --no-launch` from `app/`.
- A phone build for a change that reads server state is archived with its test server baked in. Run
  `scripts/phone-test-server start --scenario <file> --name TAL-<n>` from the repository root: a disposable Talaria
  Web server from this commit on the Mac's loopback, published to the tailnet only at
  `https://<the Mac's MagicDNS name>:<port>` with `tailscale serve` (iOS refuses plain HTTP to a tailnet address),
  seeded with the scenario's projects, files and chats and checked against it. `scripts/phone-test-scenarios/example.json` shows every field: scripted tool rows, Markdown
  replies, and chats left waiting for an approval or a clarification. Archive with its `addServerLink` as
  `APP_PRELOADED_SERVER_LINK`, then run `scripts/phone-test-server verify-build <ipa>` before publishing. A build that
  opens to a sign-in screen or to the owner's own server is an unfinished delivery. Run
  `scripts/phone-test-server stop <stateDir>` after the verdict.
- Report files changed, validation commands and results, and any unresolved risk.
  For docs-only changes, `git diff --check` is sufficient.
- Propose an `AGENTS.md` edit when these instructions drift; do not silently work
  around them.
