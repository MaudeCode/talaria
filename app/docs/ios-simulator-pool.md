# Shared iOS simulator pool

## Local XCTest with Simlock

On Xcode 27 or later with a running local [Simlock](https://incubator.callstack.com/simlock/docs/introduction)
worker, run `scripts/test-ios` directly. No numbered devices are needed. The runner
leases an iPhone 17 on the build Mac before starting Xcode. Both Xcode phases use
the granted UDID. A private device set also needs the path in the grant.
For Xcode's default device set the UDID alone is enough. Waiting for a lease happens
outside the connection watchdog. The CLI renews the lease until the runner
releases it or exits. A pre-connection recovery releases it before requesting a
fresh one. A rejected lease fails the run without taking a second device elsewhere.

Use `simlock --local daemon status` to inspect the worker. Set `TALARIA_SIMLOCK=1`
to require the CLI, or `TALARIA_SIMLOCK=0` to use the local Xcode pool.
Explicit simulator ID, runtime and device type selectors always use Xcode's
default device set. A custom `IOS_SIMULATOR_POOL_DIR` disables automatic detection.

For a T3 Simlock session, use `scripts/run-ios --build-only` and install the
signed fixture through the session's bound command. This allows a gateway to
select another Mac for interactive work. XCTest needs a local worker because
Xcode opens its simulator set directly.

## Local Xcode pool fallback

Without a worker, choose an idle local simulator with `IOS_SIMULATOR_ID` or
set up disposable `iOS Test N` devices. Use test devices without personal data.
For a manual fixture or benchmark without a numbered pool, pass the local
test device ID explicitly. A named non-pool device keeps its data on release.
CI does not use either local pool:
its disposable GitHub-hosted runners select Xcode 27.1 through
`.github/actions/setup-xcode` and boot the image's own `iPhone 17` on the newest
installed runtime up to the SDK's major version (`IOS_SIMULATOR_OS`, which can be a
newer minor than the SDK) with `futureware-tech/simulator-action` (see
`.github/workflows/app-tests.yml`).

```sh
scripts/setup-ios-test-pool
scripts/test-ios
```

Setup fills missing slots and reuses the existing pool's runtime and model.
On a new machine it selects the newest available *released* iPhone runtime.
Prerelease runtimes are skipped, identified by Apple's seed build numbering
(`24A5408d` for the iOS 27 beta against `23E254a` for 26.4 and `24A94401` for the
released 27.1), so installing a beta SDK never silently changes what local runs
and CI test against. To move an existing pool to a newer runtime, run
`IOS_SIMULATOR_RUNTIME=com.apple.CoreSimulator.SimRuntime.iOS-27-1
scripts/setup-ios-test-pool --refresh`. Select any
runtime explicitly, including a beta, with
`IOS_SIMULATOR_RUNTIME=com.apple.CoreSimulator.SimRuntime.iOS-26-4`, and a model
with `IOS_SIMULATOR_DEVICE_TYPE`. When no available iPhone matches, selection
creates one on the newest matching runtime (the newest supported iPhone unless a
model is requested) instead of failing.
`IOS_SIMULATOR_POOL_SIZE` defaults to six. `--refresh` recreates the entire shared
pool and refuses to run while any pool device is leased or booted. Refresh affects
all adopting projects. It does not copy accounts or app data.

Layout tests on another model, such as iPhone Duo (iOS 27.1 or later), set
`IOS_SIMULATOR_DEVICE_TYPE` for the run. The pool then leases any available
simulator of that model, under the same lease, instead of an `iOS Test N` slot;
like an explicit ID, a non-pool device is never erased. Create one first if none
exists:

```sh
export IOS_SIMULATOR_DEVICE_TYPE=com.apple.CoreSimulator.SimDeviceType.iPhone-Duo
scripts/select-ios-simulator   # finds an iPhone Duo, or creates one on the newest runtime that supports it
scripts/test-ios TalariaTests/ComposerChipLayoutTests
```

CI runs the hosted tests that need the native Duo, as selected by the diff, in the
**App native Duo tests** shard, on a Duo `scripts/select-ios-simulator` finds or
creates at setup-xcode's `IOS_SIMULATOR_DUO_OS`; a runner image without one skips
that shard with its reason. See
[Native iPhone Duo tests in CI](../DEVELOPMENT.md#native-iphone-duo-tests-in-ci).

### Set a Duo posture

`scripts/duo-pose <udid|booted> <open|closed|book|tent|rotate-right|rotate-left> [--screenshot <path>]`
uses the same local simulator backend as T3's 3D panel. Run Node 24 and open a
simulator in T3 first. Accessibility trust and the Device Hub window are unnecessary.
The command reads the running hub's port from
`~/.t3/userdata/device/agent-device/hub.json`. T3 starts the hub with a session
token; the command reads it from the hub's own
`~/.t3/userdata/device/hub/server-<port>.json` and sends it as a bearer header on
loopback. It is never printed. For another existing local hub,
set `DUO_POSE_HUB_URL=http://127.0.0.1:<port>`. Remote origins, credentials,
query strings, and redirects are refused. The command never starts or restarts T3.

Agents with T3 device tools acquire the shared simulator lease, then attach to
that exact leased UDID as the
[Device panel workflow](../../.agents/skills/talaria-ios-testing/SKILL.md#t3-code-device-panel)
describes, so the user can watch. Keep the lease through posture changes, app
checks, and screenshots. Use the shared command for posture control and the
returned device CLI's config/session flags for other interaction. A nonzero posture exit means the requested state
is unverified; resolve that failure before collecting layout evidence.

Use it inside the shared lease, selecting the leased UDID explicitly when another
Duo is already booted:

```sh
env IOS_SIMULATOR_DEVICE_TYPE=com.apple.CoreSimulator.SimDeviceType.iPhone-Duo \
  scripts/ios-simulator-pool bash -c \
  'exec scripts/duo-pose "$IOS_SIMULATOR_ID" book --screenshot /tmp/duo-book.png'
scripts/test-duo-pose --live
```

`booted` requires exactly one booted Duo. `tent` is Device Hub's Tent Stand
preset: the cover at 80 degrees, face down in Table Mode. Its screen turns to
landscape only when the front app rotates. `rotate-right` and `rotate-left` turn
the device a quarter turn, to the native sensor's `landscape-right` or
`landscape-left`. The cover goes to landscape and the inner panel stands on end,
669 by 951 points. After `book` a turn is the laptop posture; after `tent` the
two reach both Tent Stand directions.
`open`, `closed`, `book` and `tent` set the device upright again. Repeating any
settled target sends no command.
The result is JSON containing the device, requested pose, native state, and
`changed`, which is false for a no-op. Each call captures and validates the active
panel even without `--screenshot`. The screenshot option saves that verified PNG.
Display 1 is the 1398 by 2034 cover; display 3 is the 2007 by 2853 inner panel.
Width and height can swap with orientation.

This is an owner-approved, undocumented protocol, checked with T3's bundled
expo-device-hub 0.26.1. The single transport in `scripts/duo-pose.mjs` handles
authorization, the capture bootstrap, input admission, pose requests,
acknowledgements, and native state. A helper attaching to a simulator for the
first time reports its hinge capability in a later state packet; the command
waits for it. An
acknowledgement can arrive before the display handoff: success waits for the
requested hinge angle and active panel together. `open`, `closed`, `book` and
`tent` require 180, 0, 90 and 80 degrees respectively; `tent` also waits for
Table Mode. The hub's rotation request names the active panel's interface
orientation, and the inner panel is mounted a quarter turn from the cover, so
the command sends the one that produces the requested turn on that panel. It then
waits for a fresh native sensor (`deviceOrientation`) update; an
orientation-locked app can keep its framebuffer unchanged. Inactive panels can retain a framebuffer, so a successful
screenshot of display 3 alone does not prove the phone is open. Protocol changes,
refusals, disconnected input, and missing state fail verification. Input has a
10-second deadline; simulator discovery, capture bootstrap, and PNG capture are
separately bounded at 5, 2, and 10 seconds.

Exit codes are 0 for verified success, 2 for an unavailable local backend or
hinge capability, 3 for a missing or ambiguous booted Duo, 4 for failed pose or
capture verification, and 64 for invalid arguments. `xcodebuild test` may close
the Duo or select a clone when parallel testing is enabled; set the pose again
on the actual test destination afterward.

The hub sends input through CoreDevice. Exit 2 with `T3 cannot send input to
this simulator` means `xcrun devicectl list devices` does not list the simulator:
the per-user CoreDeviceService has stopped following CoreSimulator, and a
deleted simulator still in that list confirms it. Once that check confirms the
fault, run `pkill -x CoreDeviceService` without asking, then pose a newly
created simulator. The service restarts on the next request; other sessions'
device connections drop for a moment and reconnect. A simulator shut down and
booted again while the hub serves it answers with the hub's recorded state while
its panel never changes; the command reports that as an unverified pose. Create
a new simulator instead. The `ios-simulator-recovery` skill owns the full
procedure, including how to read the hub's own error.

`scripts/test-duo-pose` runs only synthetic protocol tests and never consults a
running simulator or T3 backend. Explicit `scripts/test-duo-pose --live`
validation also creates a disposable Duo, owns its shared lease, exercises
closed/open/closed, book, rotation, Tent Stand in both directions, screenshots and repeated-target no-ops, then deletes only that
test device. The live portion skips clearly when the Duo type or running local
T3 backend is unavailable. CI runs the synthetic tests without live accounts,
Accessibility access, or a simulator backend.

Every consumer uses `/tmp/ios-simulator-pool-$EUID/pool.lock` for setup/admission
and `leases/<UDID>.lock` for the duration of a device session. Locks use macOS
`shlock` and the owning process PID; `leases/<UDID>.pgid` beside each lease
records the owner's process group, which an executed helper shares with its
command. `IOS_SIMULATOR_ID` selects a specific device under the same lease.

An owner killed with SIGKILL, such as a harness timeout, never runs its EXIT
trap, so its device stays booted under a dead lease. Every acquisition, whatever
it selects, first reclaims such devices: a device is reclaimed only when its
lease owner PID is dead, no process remains in its recorded process group, and
simctl reports it `Booted`. Reclaiming shuts it down, erases it when it is an
`iOS Test N` pool device (or quarantines it when the erase fails), removes the
lease and `.pgid`, and names the device and dead owner on stderr. A booted device
with no lease, a live owner, a surviving process in the owner's group, or a lease
without its own `.pgid` (one an older copy of the helper wrote) is never taken over;
inspect and stop its workload before manually shutting it down. Exit 75 means
busy; exit 69 means no matching available device.

`IOS_SIMULATOR_POOL_DIR` is only for isolated synthetic tooling tests. Never point
two real consumers at different lock directories for the same devices. The old
app-specific pool-directory and size variables are no longer used. The existing
app-specific simulator-ID variable remains an alias in each test runner.

## Use from another iOS project

Copy `scripts/ios-simulator-pool`, `scripts/setup-ios-test-pool` and
`scripts/select-ios-simulator` into its `scripts` directory. These generic files
are intentionally vendored identically so checkouts and CI do not depend on a
sibling repository or a globally installed package. Keep the shared protocol
compatible when updating a copy. For a machine-wide command, optionally install
just the standalone helper with `install -m 755 scripts/ios-simulator-pool
~/.local/bin/ios-simulator-pool` after creating `~/.local/bin`. Setup still runs
from an adopting repository.

The standalone helper leases and boots a device, exports `IOS_SIMULATOR_ID`, runs
a command, and shuts down and releases the device when that command exits.
Pool devices (`iOS Test N`) are also erased on release so no test-host state
carries over; a device whose erase fails is quarantined until a later erase
succeeds, and an explicitly selected non-pool simulator is never erased:

```sh
scripts/ios-simulator-pool bash -c '
  exec xcodebuild test -project Example.xcodeproj -scheme Example \
    -destination "platform=iOS Simulator,id=$IOS_SIMULATOR_ID" \
    -derivedDataPath .codex-tmp/tests -parallel-testing-enabled NO
'
```

Use a foreground command that owns its children; do not detach work from the
lease. Existing bash runners may source the helper, call `ios_pool_acquire`,
and call `ios_pool_release` in their EXIT trap after stopping/waiting for their
child process. Preserve worktree-local build products and app-specific test
identities. Run `scripts/test-ios-simulator-pool` for the synthetic contract check.

## Migration

Update old worktrees before using the generic pool. Their old names and separate
locks do not participate in this protocol. Do not pass generic UDIDs to old
runners. Only retire legacy pool devices after their existing setup and lease
locks are acquired and they are confirmed shut down; never delete a normal or
active simulator. Pool size does not override a project's own concurrency cap.
