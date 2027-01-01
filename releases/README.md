# Release-set metadata

`release-set.schema.json` defines version 1 of the immutable release receipt.
Its identifier is the monorepo source SHA. Each changed component is built from
that SHA; an unchanged component retains its previous tag, artifact, source and
original release-set identifier. Versions are independent. Supported contract
versions are explicit capability sets; peers must share a capability, and the
new servers must still support the previously released App. Changed components
must advance beyond every published version in their namespace. Web stable and
experimental versions advance independently; switching channels does not reset
that channel's published version history.

A release set's evidence is its own run's build and publication receipts.
Reused components retain their authenticated release manifest's evidence when
old Actions runs expire. The previous document must come from the trusted
completed-release publication.

A `candidate` records the intended App build number, locally built Web image
digest and Relay deployment target. It cannot claim a new Relay deployment or
any publication receipt. A `complete` document additionally requires successful
publication evidence for every changed component and the actual deployed Relay
revision. Unchanged components are not republished. Failed or partial runs must
remain diagnostics; changing `status` alone cannot complete them.

Evidence records identify successful workflow gates and their exact source.
JSON validation checks consistency, not whether a remote job actually ran.
Only the trusted root workflow may assemble and publish the completed receipt
from its own successful jobs. Never use an operator-authored JSON receipt as
authorization to deploy or upload.

The Web image digest is the registry manifest digest, not a mutable tag or Docker
config/image ID. Agent identity contains its exact version and immutable source
SHA or published image digest (or both). It is an external dependency, not a
fourth component. The App marketing version and build number, Web image digest,
and Relay source/deployment identity are the rollback inputs.

Historical release sets published while the feedback bridge lived in this
repository may still record `bridgeImage` on Relay plus `buildBridge` and
`publishBridge` evidence; the schema keeps those fields optional so published
manifests stay valid, and new releases no longer build or publish a bridge
image (`MaudeCode/feedback-intake` publishes the shared `feedback-bridge`
image).

Run `scripts/check-releases` for isolated synthetic validation. It installs the
pinned release-tool dependencies in a disposable virtual environment and
requires no accounts, credentials, tags or running services.

The Web updater's publication contract is a GitHub release named
`release-set-<releaseSet SHA>` with a `release-set.json` asset. Prepare it as a
draft; publication of the completed manifest follows component build
and publication receipts, and only the version tags follow it. Never replace a published
manifest. Component notes and tags keep their own App/Web/Relay namespaces.
See [Web update behavior](../web/docs/talaria-updates.md) for authentication and
source-install safety boundaries.

## Runners and handoffs

Every job in every workflow runs on a GitHub-hosted runner; the repository is
public, so they cost nothing. Jobs that need Xcode, an iOS simulator or Apple
signing run on `xcode-27` (GitHub's Xcode 27 public-preview image, macOS 27
arm64) and select Xcode through `.github/actions/setup-xcode`; every other job
runs on `ubuntu-latest` and installs its tools through the `release-python`,
`release-node`, `release-ruby` and `docker-plugins` actions.
`scripts/check-hosted-runners.py` fails when any job, for any event, can resolve
to another runner, a workflow references the retired NAS credentials, or a
third-party action (also inside a local composite action) is not pinned to a
full commit SHA; its test fails when a macOS job appears or loses its native
dependency:

| Workflow | Job | Native dependency |
|---|---|---|
| `app-tests.yml` | `app-build` | `app/ci/build-for-testing` once; in hosted mode, uploaded as the `app-test-build` artifact for the test jobs, then, for a full hosted lane, `swift test` for TalariaKit on the same runner |
| `app-tests.yml` | `app-test` | `xcodebuild test-without-building` in the simulator: the hosted unit tests (TalariaTests) in up to four shards that `app/ci/hosted-test-shard` plans, in full on full runs and only the tests the diff reaches otherwise |
| `app-tests.yml` | `package-test` | `swift test` for TalariaKit (every native contract class and the decoding of Web's recorded responses) in build and contracts modes, and beside a selective hosted lane |
| `ci.yml` | `app-macos-tooling` | exercises the macOS `lockf`/`simctl` runner scripts with fakes |
| `ios-release-build.yml` | `build` | `xcodebuild archive`, and signing, IPA export and verification through the shared `ios-signing` and `ios-publish` actions |
| `release-set.yml` | `app-dry-build` | unsigned `xcodebuild archive` |
| `release-set.yml` | `app-publish` | the shared `ios-publish` action, which verifies the IPA (`codesign`, `plutil`, `security cms`) before it uploads |
| `recover-cutover.yml` | `app` | the same `ios-publish` verification and upload, resuming the original IPA |

A release runs no test suite and no compatibility gate (TAL-2828). CI owns
verification: pull requests and main pushes run the fast checks their diff
reaches, and a manual run of `ci.yml`, which Pipeline dispatches on main
daily, runs every suite at full depth (every storage backend, every supported
Agent release, every Playwright shard, both App targets). A release builds,
signs and publishes the commit it was given and waits on nothing:
`production-cutover.yml` names no `checks` to the shared `release-preflight`
action. `prepare` plans, the builds start at once, `build-gate` requires every
selected build, and then Relay, Web, the App and the manifest publish. To
release a commit the full run tested, dispatch the release with that run's
commit as `sha`.

`app-tests.yml` splits TalariaTests into simulator jobs that share the one build.
`app/ci/hosted-test-shard` plans them for each run from the classes the tested
checkout declares and the measured times in `app/ci/hosted-test-weights.json`
(per class and method, with a fallback for new ones, and the job timeline). It
puts the heaviest class first on the least loaded shard and takes the fewest
shards predicted to finish within 10% of the fastest width, at most four. The
last iPhone 17 shard of a full lane also runs every class the others do not, so
a class the planner missed still runs. A lane with native iPhone Duo tests gives
one of the four to the Duo shard. The `App hosted tests` job then requires every
planned identifier to have run exactly once, in its own shard. When the suite
changes, refresh the weights from green full runs; the file records its runs.

Each shard job boots and prepares its simulator while the build runs. On a full
hosted lane the build job runs the package tests after its upload, so the shards
never wait on them, and the build job and four shards fill the five macOS slots.
A selective hosted lane runs its package tests in their own job, and the planner
leaves that job a slot (TAL-2402). Outside pull requests at most two shard jobs
run at once, longest first (TAL-3641).

Nothing re-runs a release by itself: the operator may re-run its failed jobs on
the same commit, and a source fix is a new commit and a new dispatch. The
publication jobs record their phases (npm publish and readback, GHCR copy,
TestFlight transfer and processing) in the step summary. CI's `app-build` job
caches the App's Swift package checkouts (`app/DerivedData/SourcePackages`), keyed
by both `Package.resolved` files, but not the rest of DerivedData, which a fresh
checkout's mtimes would rebuild anyway. The package tests (`app-package-tests`)
cache TalariaKit's SwiftPM checkouts and its build products, and set the sources'
mtimes from their commits so those products are reused (TAL-3516). Release App
builds restore no cache.

The signed build sets up signing with the shared `ios-signing` action
(`MaudeCode/.github/actions/ios-signing`, pinned by commit). It imports the
distribution certificate into the job's own keychain and installs a checked App
Store profile for the App and each extension. Its post step removes the keychain,
the profiles and the App Store Connect key whether the job passed or failed.

CI's Web contract probe, on Linux, holds Web's responses to the committed
`contracts/fixtures/live-responses.json`, which the App package tests decode, so
a Web change that alters no response starts no macOS job
(see [contract validation](../CONTRACT_TESTS.md)); on a full run the Web end-to-end suite runs
in six Playwright shards, and the Docker smoke in two jobs of Compose variants
and one of Agent upgrades, beside a job that cross-builds the image's Node stage for arm64, as the
release's two-platform build does. Release-plan preparation,
Relay/Web builds, publication receipt jobs, manifest assembly, TestFlight
inspection and cutover recovery run on Linux too.
The Web image build caches its layers in the GitHub Actions cache
(`type=gha`, scope `talaria-web-release`); `actions/github-script` hands the
runtime token Buildx needs, masked, to that one build step.

`web-publish` uses `publish.py`'s `publish_image`: GHCR tags are immutable, so
a tag that already serves the built digest is left alone on a retry and one
serving another manifest fails the job; the tag is then read back at the built
digest.

One `web-publish` job publishes Web: npm first, through the OIDC token npm
trusted publishing accepts, then the GHCR image once npm's readback matches the
built tarballs. It runs the workflow's own `publish.py`, as Relay does, so a
publication fix applies to an existing release.
Between the two, the workflow's own `smoke_npm.py` installs the published
`@maudecode/talaria-web@<version>` and requires it to boot; a failure stops the
job, so `publish-set` never completes the set and no updater offers it.

Release handoffs are GitHub Actions artifacts of the release run, kept 30 days
(the recovery window). A run step cannot reach the artifact service, so the
seam is split: `artifacts.py put NAME DIRECTORY...` archives each directory as
`$RUNNER_TEMP/release-handoffs/<artifact>/<name>.tar`, where the artifact is
named `handoffs_<run>_<attempt>_<name>[.<name>...]`, and records the SHA-256
with the run, attempt and selected release commit in the job outputs;
the very next step uploads that directory with `actions/upload-artifact` under
the name `put` reported. A job's last `put` reports every handoff the job
staged, so the Web image, the IPA and the dSYMs each travel as their own
artifact and receipt assembly never downloads them. `get` restores only
forwarded producer outputs whose run and source match the current job and whose
attempt is not in the future; it finds the one unexpired artifact of that run
and attempt that holds the name through the REST API, checks that GitHub
attributes it to the same run and workflow head (`GITHUB_SHA`), downloads it with `gh run download`
using the job token (`actions: read`) and checks the archive against the
recorded digest before extracting it with the stdlib `data` filter, so no member
can escape. A missing, expired, ambiguous or changed handoff fails the job; there
is no fallback. `releases/test_publication.py` fails when a `put` is not
uploaded by the next step or a job downloads artifacts without the digest check.
Recovery addresses only the authenticated original `production-cutover` run.

The repository is public, so any signed-in GitHub user can download its
artifacts. Handoffs carry only public build outputs and receipts: the plan,
notes, receipts, npm tarballs, the OCI images that GHCR publishes, and the
App Store-signed IPA and dSYMs. Credentials never enter a handoff. Diagnostics,
the candidate and completed manifests, fuzz results (30 days), UI performance
metrics (30 days) and failed UI performance result bundles (14 days) are plain
artifacts of their run. Each component still has a separate environment and job
token.

## Workflow commands

`cli.py prepare` checks that the source is on `main` after the last release set, plans the component versions, generates notes,
and records the previous published App source. Its request contains only
`sourceRevision`, `tags` (App/Web/Relay), and `relayDeploymentId`. A previous
manifest is downloaded with `cli.py previous SHA`; drafts and inconsistent
identities are rejected. Unchanged components retain their complete prior
records and compatibility metadata.

Preparation creates no tag in either mode. A changed component is planned from
`sourceRevision` alone; its tag must not exist yet, except at that commit from an
earlier attempt. An unchanged component's tag must still name its released source.

`smoke_npm.py SPEC` installs an npm spec (a tarball path or
`@maudecode/talaria-web@<version>`) with the updater's `npm install --global
--prefix` command, starts its bin in the foreground with the e2e suite's isolated
environment and the package's own replay sidecar, and fails with the server log
tail unless `/health` answers 200 within 60 seconds.

`build.py COMPONENT --plan PLAN --output NEW_DIRECTORY` builds without publishing:
an unsigned App archive with verified bundle versions, the Web contracts and
server npm tarballs plus a multi-platform OCI archive, or typechecked and stamped
Relay functions. CI owns Relay's test suite and its validation against an anonymous
local backend, so the Relay build runs neither (TAL-3437). Use an output directory
outside the source checkout.
Local execution writes `build-result.json`; Actions execution additionally writes
a receipt tied to the actual run. An unsigned App archive is not an installable
device-validation build.

Every App and Web build, including the signed production and Nightly App builds,
stamps through `scripts/stamp-release.py`, which also packages the release's
What's New announcement generated from its fragments: the App's Info.plist
`TalariaWhatsNew` string and Web's `_whats_new.json`. A release whose fragments
announce nothing packages none. See `app/docs/release-notes.md`.

`build.py web --experimental --output NEW_DIRECTORY` packs only the Web npm
package for the Experimental channel from `HEAD`, without a plan or Docker image:
version `<latest web-v tag, patch + 1>-exp.<12-hex source>`, tag `web-exp-v<version>`, and
the contracts package bundled so installs never look it up. The bundle also carries
each direct dependency the contracts closure peer-depends on (`ws`), which npm would
otherwise install as an empty directory. Before writing `build-result.json` it runs
`smoke_npm.py` on the final tarball. `experimental.py push
BUILD_DIRECTORY` pushes that tarball to `ghcr.io/maudecode/talaria-web-experimental`
as `sha-<source>`. `experimental.py advance SOURCE` moves `experimental` forward to the newest
published `sha-` commit on `main`, never behind its current revision, then keeps the newest 50 package versions plus
the `experimental` and `nightly` targets. CI calls the `web-experimental.yml` workflow on each `main` push and full run once
the Web artifact's jobs pass (`changed-components.py --check-results=web`: path detection, release metadata, the Web
suites, Agent image, Docker smoke and contract probe), without waiting on the App or Relay jobs (TAL-2848). It runs
them when the diff from `experimental.py base` (the revision `experimental` names, or the push's base while the tag
is missing) changes the Web artifact, so a Web change whose own checks failed ships with the next green commit. A
`main` run tests only the changes since the last run that completed, so the check also takes the newest published
`sha-` build on the commit's history (`experimental.py base --verified-on`, which passed its own checks even when its
advance failed) and requires the run to have selected every Web artifact suite the range since it reaches, all of them
for an unknown base, with the Agent image job verifying every release added since that build: a docs-only push after a
failed Web change publishes nothing until a run passes those checks (TAL-3161). The daily full run selects every suite,
so it publishes whatever the pushes before it could not (TAL-3594).
`changed-components.py --web-artifact` decides: any Web suite (`web_server`, `web_frontend`, `web_e2e`, or
`web_sidecar`, which shared contract changes also select), a release fragment with a `web` entry,
or a What's New stamp input. Only `advance` is serialized.

The Nightly channel sits between Experimental and Stable. `nightly.yml` has no GitHub cron: the external Pipeline
service (`MaudeCode/pipeline`) dispatches it daily on `main`, and that service holds the schedule. A
manual dispatch on `main` works the same way.

For each run, `nightly.py select` picks the newest `main` commit whose push runs of both `ci.yml` and `app-main-ci.yml` passed after the `nightly` git tag, and does
nothing new when there is none, or while a production cutover is queued or running. Before any new publication,
it compares the selected commit's `.github/workflows` tree with a fresh fetch of `main`. If they differ, selection
fails before the Web promotion or TestFlight upload because the workflow token may be unable to move the tag.
`experimental.py advance SOURCE
--tag nightly` then moves the forward-only `nightly` GHCR tag to the newest Experimental build on that commit's history,
so Nightly reuses the Experimental artifact; it runs even when no new commit was selected, so a build published after
its source was recorded still reaches Nightly. The App build rechecks for a cutover once it holds the
`talaria-testflight-publication` queue, so the two never pick the same build number.
When `scripts/changed-components.py` selects the App since the last Nightly, `ios-release-build.yml` with
`channel: nightly` builds it as the next patch after the latest `app-v` tag, `nightly.py verify` checks its Nightly
identity and writes its notes, and the shared `ios-publish` action sends it to TestFlight internal testing through the
same upload and `VALID` readback as production. Only after both succeed does `nightly.py record` move the `nightly`
git tag, so a failed run is retried the next night.

Signing, the build number, the IPA export and its verification, and the upload come from the shared `ios-signing`,
`ios-build-number` and `ios-publish` actions in `MaudeCode/.github` (its `IOS.md`), pinned by commit and reading the
organisation's signing secrets. The build number is App Store Connect's highest for the version plus one; a re-run for
the same version and commit gets the number it already uploaded. Nightly numbers and uploads as its own `nightly`
variant, because it stamps a different identity into the same commit's app than production does. A production
upload runs in `app-publish` only after `publish.py verify-app` has authorized the trusted main cutover, matched the
IPA to its build receipt and written its notes; `publish.py app` then records the build `ios-publish` read back
`VALID`. Both channels write the App's release notes since the highest lower `app-v` tag
(`app/ci/release_notes.py testflight`), which `ios-publish` sets as the build's en-US TestFlight "What to Test" text
once the build is `VALID`, updating an existing en-US localization rather than adding another, so a retried run stays
idempotent. Uploading the same version and build number again is success, so a re-run never uploads twice. Notes need
the source's tags, so every upload job checks out full history. A recovery runs the reviewed `publish.py` and notes
generator that `recover-cutover.yml` archives, against the older source. Dispatching `ios-release-build.yml` with a
commit and a version is a signing check: it builds, signs and verifies the IPA without an environment, a release plan
or an upload. See [TestFlight What to Test](../app/docs/release-notes.md#testflight-what-to-test) for the text's format.

`cli.py assemble` combines receipts and notes; a missing build or publication
receipt, a changed artifact identity, and attempted completion of a dry-run plan
fail.

## Root workflow

Release by dispatching `production-cutover.yml` (titled **Release**) on `main`,
following the shared tag-last contract in `MaudeCode/.github`'s `RELEASES.md`
(TAL-2342). Pipeline's Releases page dispatches it; from a terminal:

```sh
gh workflow run production-cutover.yml --repo MaudeCode/talaria --ref main -f tag=v1.10.1
```

A release is `(tag, sha)`. `sha` is optional: left empty, the release is of
`main`'s head when the run started; given, it is any commit on `main` after the
last release. The run stays on that commit whatever merges afterwards: every job
reads it from preflight's `sha` output, never `github.sha`, which is the workflow
revision. The workflow revision runs the orchestration and names the run; the
selected commit is what is checked out, verified, built, recorded in the
manifest and tagged. The run, titled `Release v1.10.1`:

1. `preflight` runs `release-preflight` (pinned to a full commit SHA), which
   refuses anything but a dispatch on `main`, a malformed or existing `vX.Y.Z`
   tag, a version that does not come after every existing one, a `sha` that is
   not on `main` after the last release, and one whose `.github/workflows` tree
   differs from `main`'s: `GITHUB_TOKEN` could not tag it, so release a newer
   commit. It also reports which named main CI jobs already passed on the
   commit (`checks`), without waiting for any;
2. reads the latest published release set and plans `<component>-vX.Y.Z` for the
   components whose inputs changed since their released source (`releases/autorelease.py`).
   Each component tracks its own directory and its entries in `changelog.d/` (App by default).
   App and Relay also track `contracts/versions.json`, and App and Web track
   `contracts/whats-new.schema.json`. Unchanged components keep their tags.
   It does not wait for main CI and writes no ref;
3. runs `release-set.yml` with the plan: every gate and build, then publication;
   `prepare` refuses a source that is not after the last release set;
4. `publish-set` creates `release-set-<sha>`, which is not a version tag, and
   attaches the completed manifest to it. It and the `tag` job hold a
   `contents: write` token, so they check out the workflow revision with full
   history and run its tooling, never an older selected commit's;
5. the `tag` job then creates the changed components' annotated tags at the
   source with their GitHub releases, and then the root `vX.Y.Z` tag with
   `release-tag`. Nothing else creates a version tag, and each step accepts what
   an earlier attempt created.

No version tag exists until everything published. A release that fails before
`publish-set` leaves its version unused: fix the cause and dispatch the same
version again. A version that published anything (a Relay deployment, an npm
version, a TestFlight build) cannot publish other bytes, so a fix after that
ships as the next patch version. Publication authority is unchanged: the run is
a `workflow_dispatch` on `refs/heads/main` whose caller is
`production-cutover.yml@refs/heads/main`, which `release-set.yml`,
`publish.py authorize`, `ios-release-build.yml` and `recover.py` require.

If the `tag` job fails, everything has published: re-run that job. Every ref
the release writes (`release-set-<sha>`, the component tags, the root tag) uses
the workflow's `GITHUB_TOKEN`, so if a workflow file changed on `main` while the
release ran, GitHub may refuse it as it did for TAL-421. The step then fails and
prints the exact command that pushes that ref at the frozen commit; run it from a
clone, then re-run the failed jobs. Nothing retries it or uses another
credential, and an existing ref is reused only when it names the same commit.

The `release-freeze` commit status keeps that from happening (TAL-2516,
`RELEASES.md` rule 6). The release's `freeze` job, right after preflight, sets
it to failure on every open pull request that changes a file under
`.github/workflows/`, then checks again that `main`'s workflow files still match
the release's commit, since one could have merged between preflight's check and
the freeze. The `release` job needs `freeze`, so a release that could not set
the freeze, or whose workflows no longer match, publishes nothing: dispatch the
same version again from a later commit. Its last job, `thaw`, sets the status back
to success however the release ended, unless another release is still running.
`release-freeze.yml` sets it on every pull request push, Dependabot's and
forks' included: failure while a release runs and the pull request changes a
workflow file, success otherwise. It runs on `pull_request_target` and checks
out nothing. It is not part of CI, so `CI Gate` ignores it. A red `release-freeze` means a release is running: wait for it
to finish. The status turns green by itself; nothing needs pushing or
re-running.

The plan's request has this shape; `release-set.yml` dry runs take the same:

```json
{
  "sourceRevision": "<40-character main commit SHA>",
  "tags": {"app": "app-v1.10.1", "web": "web-v1.10.1", "relay": "relay-v0.2.0"},
  "relayDeploymentId": "<existing production deployment ID>"
}
```

`previous_release_set` is the last completed set's SHA. Preparation checks all
published root releases and rejects a missing or stale predecessor once a
release set exists. Before the first set, omit the predecessor. Preparation
builds all three components, records a null `previousAppSource`, and generates
notes from the root commit on the selected source's first-parent history.

The cutover builds every changed component, then deploys Relay, publishes Web and
uploads the App at once, and publishes the manifest last. Nothing publishes
before `build-gate` has every build. The ordering keeps only the
constraints that hold (TAL-414):

- Relay deploys before Web and the App publish: the new Web and App expect the
  new Relay, and the previous Relay serves them until the deployment succeeds.
- Web and the App publish at once; neither needs the other published.
  The TestFlight upload, whose processing to `VALID` is the longest publication,
  therefore starts right after the Relay deployment.
- The manifest publishes after every selected publication read back
  (`check_results.py publication`): the Web updater reads only that manifest.
  The component releases and every version tag follow it in the `tag` job.

Publication is fail-closed rather than all-or-nothing: a failed Relay
deployment stops Web and the App before they publish, but Web and the App no
longer stop each other. Either can then be public without the manifest, and
both work with the released peers. **Re-run failed jobs** on the same run
retries the failed one, whose retry accepts the identical bytes already
published, and then `publish-set`. The App-only recovery workflow still covers
a failed App upload after Relay and Web succeeded.
A `release-set.yml` dispatch with `dry_run=true` rehearses the same gates without
publication credentials when a change to the release tooling needs it.
Unchanged components skip their build/publication jobs. Required
jobs that fail, cancel or unexpectedly skip block completion.

Credentials are scoped to jobs: `relay-production` supplies the matching
production deployment key, `web-release` authorizes the `web-publish` job whose
OIDC token npm trusts and whose job token writes the GHCR image, `testflight` supplies Apple signing/upload credentials, and
`release-set-publication` grants the job's release-write token. These
environments must allow the trusted `main` workflow.

`@maudecode/talaria-web-contracts` and `@maudecode/talaria-web` trust GitHub
organization `MaudeCode`, repository `talaria`, workflow
`production-cutover.yml`, environment `web-release`, with direct publishing
allowed. Production releases use no long-lived npm token. The caller and
reusable release jobs both grant `id-token: write`; npm publication needs a
GitHub-hosted runner because self-hosted OIDC publishing is unsupported.

Fresh dispatches require unused component release names. If only `publish-set`
or `tag` fails, use **Re-run failed jobs** on that same Actions run. It verifies
the original manifest fingerprint, notes and asset checksums before reusing
matching root and component releases and tags, finishing missing draft uploads. Conflicting
records are rejected; published assets are never overwritten.

The App publication job also supports **Re-run failed jobs** on the same run.
It verifies the retained IPA's local SHA-256 and resumes the existing Apple
upload only when its hash-named remote file, size, type, app/version/build and
upload identity match. Apple rejects optional checksum declarations on commit;
the helper follows Apple's native `uploaded: true` request. If Apple returns a
per-file MD5 or SHA-256 checksum, it must match the retained IPA. When that
optional field is absent, recovery relies on the authenticated upload identity;
it does not verify the remote bytes against an Apple-attested digest.
The receipt's `ipaSha256` identifies the locally verified/transmitted artifact.
Both file delivery and the matching build's `VALID` processing state must pass
before writing a receipt. A lost upload response,
processing timeout, or receipt/handoff failure does not upload a duplicate build.
Ambiguous records, mismatched supplied checksums, failed processing, and unverified existing
builds fail closed. Apple build/upload IDs are retained in `apple-build.json`
and the job log; successful cleanup retains this small publication evidence.
The helper uses Apple's [build-upload API](https://developer.apple.com/documentation/appstoreconnectapi/build-uploads).
API tokens renew during the processing wait; signing keys stay
in a private temporary file and never reach the asset-upload host.

Builds and publishers preserve the workflow revision's release tools and notes
schema before switching to the selected source. Recovery takes the same
concurrency lock and workflow freeze as the production cutover.

If App publication failed after every selected build and any selected Relay
and Web publications succeeded, use the **Recover failed cutover App
publication** workflow on main. Supply the original production-cutover run and
attempt, and explicitly confirm publication. It authenticates the original
GitHub job results, downloads that run's handoff artifacts with the recovery
job's token and checks each against its recorded hash, checks that the release is still current, and
resumes the same IPA/upload using reviewed publishing tools, publishes the completed set, and
then creates the component tags and the root tag the original run did not reach. Release handoffs expire
after 30 days, so recovery must start within that window.
Original receipts keep their original run URLs; resumed upload evidence names
the actual recovery run. It neither rebuilds the App nor republishes Relay/Web.
Missing, changed, or incompatible original evidence fails closed. After a
recovery run starts publication, retry its failed jobs on that same run.

Inspect Relay/Web deployment side effects before retrying their failed jobs.
A fresh dispatch or **Re-run all jobs** can create new build identities and is
not a recovery path for partially published releases.
Never describe a partial run as complete. Retain the previous manifest's
component identities for rollback.
