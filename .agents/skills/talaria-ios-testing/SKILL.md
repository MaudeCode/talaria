---
name: talaria-ios-testing
description: Run Talaria XCTest and simulator validation, including iPhone Duo posture and panel screenshots, for compiled App changes, explicit test requests, and simulator runtime checks. Use targeted tooling checks for CI scripts, documentation, and release-note edits.
---

Run app commands from `app/`; unqualified source and tooling paths are relative
to `app/`. GitHub workflows and shared contract documentation remain at the root.

# Talaria iOS testing

Use terminal validation. Prefer XcodeBuildMCP when it is available; otherwise use
`xcodebuild` and `xcrun simctl`. For interactive simulator checks in T3 Code, use
the Device panel workflow below.

## Validation scope

Use XCTest for compiled App sources, test targets, bundled resources, entitlements,
and Xcode configuration. For CI, helper scripts, docs, skills, and changelog-only
changes, run their focused tooling/schema checks instead. Root
`scripts/changed-components.py` records CI routing; inspect the actual diff rather
than selecting tests from a ticket's `app` label. Shared HTTP/SSE changes also
use the contract skill.

## XCTest

Follow the root [local validation rules](../../../AGENTS.md#local-validation)
for what to run before pushing and merging.

App logic that needs no app host lives in the `TalariaKit` package; its tests
run on macOS without a simulator: `swift test --package-path TalariaKit
[--filter <Class>]`. Run focused tests for the change, plus the router's
explicit `TalariaKitTests` selection with `scripts/test-package` before the
first push when the plan has one (`scripts/test-ios --changed --dry-run` prints
the plan).

Run simulator-hosted XCTest only through `scripts/test-ios [test-identifier ...]`.
Prefix `TALARIA_TEST_SCREENSHOTS=1` when the run's screenshots are the evidence; other runs render only a failing test's
window.

1. Run the smallest focused test identifier that covers the change (the tests
   the diff adds or changes, and for hosted UI changes the classes covering the
   changed screens; name them in the PR).
2. Wait for it to finish.
3. Do not run a whole target locally before review, commit or merge; CI proves
   the router's `TalariaKit` and PR-selected suites on the exact head. When
   `scripts/test-ios --changed --dry-run` answers `full` for hosted tests only
   because a production file has no ownership rule, run the affected screen
   classes locally instead (add the `hosted-tests` PR label for changes to shared
   navigation, the app shell, the design system or test fixtures). For diagnosis
   or an explicit owner request, `scripts/test-ios --changed`,
   `scripts/test-package` and `scripts/test-ios TalariaTests` still run the
   broader or full targets. HTTP/SSE changes also require the contract checks.
   For UI changes, also run the flows they touch from
   [phone checks](../../../app/docs/phone-checks.md) on a signed physical-device
   build.

To investigate a failing or flaky test, copy its `Target/Class/testMethod` from the failure and repeat it alone: `scripts/test-ios --repeat N <identifier>` locally, or `scripts/test-ios --remote --sha <pushed SHA> --repeat N <identifier>` on a hosted runner while CI runs. It stops at the first failing attempt and reports it; never repeat until green. See [Repeat one test](../../../app/DEVELOPMENT.md#repeat-one-test).

PR CI builds the App and runs its selected TalariaKit and hosted tests once.
When an unlabelled PR would select the full hosted target, CI runs only the
hosted methods the diff adds or changes. The `hosted-tests` label enables the
full selection. Main CI and release runs retain their existing test plans.
Use the explicit diagnostics command above for repeated runs.

The script serializes runs within one worktree and leases pooled simulators across
worktrees. Let the current run finish instead of starting an overlapping run.

## Simulator validation

- For iPhone Duo layout, posture, or panel screenshots, read the [Duo posture workflow](../../../app/docs/ios-simulator-pool.md#set-a-duo-posture) before selecting a device. Use the shared `scripts/duo-pose` command inside the simulator lease.
- Validate app UI through hosted XCTest and simulator tooling. Use those
  tools instead of Computer Use.
- Build and launch the app for UI or runtime changes, then provide a short manual
  simulator test plan.
- Install only normally signed builds for manual simulator testing. Builds made
  with `CODE_SIGNING_ALLOWED=NO` break Keychain entitlements when installed.

### T3 Code Device panel

For a compatible Simlock host, build the signed fixture with
`scripts/run-ios --build-only`, then use `device_list` and `device_open` on
that host. From the directory named by `device_open`, use the returned
command to `install dev.kil.talaria.xctest <printed-app-path>` and launch
as in step 3. Return the lease with `device_close` and `shutdown=true`.
Do not take a second local lease for the same session.

For the local Xcode host, select an idle test device with `IOS_SIMULATOR_ID`
if there is no numbered pool:

1. Start `scripts/run-ios --prepare-only` in a persistent terminal session. Keep
   the runner alive throughout inspection; it owns the shared simulator lease and
   the isolated app build. Wait for it to print `Simulator ID:` and
   `Fixture bundle ID:`.
2. Call `device_list`, then `device_open` with that exact `deviceId` and its local
   `hostId`. Opening a default device can bypass the lease and select another
   worktree's simulator.
3. Run every interaction through the exact `agent-device` command path that
   `device_open` returns; it is already bound to that device and session.
   Launch the fixture with `open dev.kil.talaria.xctest
   --launch-args=--ui-test-fixture`, adding a `--launch-args` per fixture
   scenario, then use `snapshot -i` and its element references for interactions.
   Capture visual evidence with `device_screenshot`; to record a transition
   between screens, follow
   [Record a screen transition](../../../app/DEVELOPMENT.md#record-a-screen-transition)
   and judge its frames against the cases the change touches in
   [Transitions](../../../docs/design-system.md#17-transitions-app).
   Keep evidence outside git. Pool simulators are shared
   across threads: if `open` reports `DEVICE_IN_USE` by another session, stop
   and ask the user. Never reuse or close another session.
4. End the app session with `close` through that command, without `--shutdown`.
   Detach with `device_close` for the same host/device and `shutdown=false`.
   Then interrupt the runner and wait for it to exit. Verify the simulator is
   shut down and its lease file is gone, using the paths in
   [the shared pool guide](../../../app/docs/ios-simulator-pool.md). The runner
   owns shutdown, disposable-device erasure, and lease release.

Outside T3, or when its device tools report unavailable, use `scripts/run-ios`
to open Apple's simulator app. Device panel checks supplement the XCTest and
physical-phone requirements above.

If simulator setup, selection, or raw `xcodebuild` fallback is needed, read the
relevant sections of [DEVELOPMENT.md](../../../app/DEVELOPMENT.md#local-validation-with-xcodebuildmcp).

Report each validation command and result. Distinguish failures caused by the
change from unrelated environment failures.
