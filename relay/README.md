# Talaria Relay

Run component commands from `relay/`. Repository workflows live in
`../.github/`. See the [root release procedure](../releases/README.md) for
publication.

Profile-isolated Convex relay for Talaria notifications and aggregate Live Activities.

Talaria signs in natively with Apple and receives a relay session. An owner registers each Hermes server once, and Hermes stores its Ed25519 signing key locally. Any authenticated Hermes profile can then redeem its relay invitation through that registered publisher. Hermes publishes a separate signed snapshot for each opaque profile scope, and the relay copies state only into relay accounts granted that scope.

The v2 enrollment model intentionally does not accept v1 publisher credentials.

The relay accepts bounded semantic state only. It does not accept transcripts, provider credentials, or Hermes authentication secrets; a running tool is described by its kind and a target label of at most 64 characters.

## Local development

Use Node 24 and the pnpm version pinned in `package.json`. To start a local
Convex deployment, run these commands from `relay/`.

```sh
pnpm install --frozen-lockfile
pnpm convex deployment select local
pnpm dev
```

For the full Relay check, run this from the repository root with Python 3
available. It installs dependencies from both lockfiles, runs the typecheck
and tests, then validates Convex in a disposable anonymous deployment.

```sh
scripts/check relay
```

To run the typecheck and tests directly from `relay/`, install both sets of
dependencies first. The bridge and sanitizer suites load `sharp` from the
bridge's npm install.

```sh
pnpm install --frozen-lockfile
npm ci --prefix bridge --no-audit --no-fund
pnpm check
```

## Production configuration

Set these once on the production Convex deployment:

```text
APNS_TEAM_ID
APNS_KEY_ID
APNS_PRIVATE_KEY
APPLE_SUBJECT_HASH_KEY
APPLE_CLIENT_IDS=dev.kil.talaria,dev.kil.talaria.branch
FEEDBACK_OPERATOR_TOKEN_SHA256
```

`APPLE_SUBJECT_HASH_KEY` is a random server secret used to pseudonymize Apple's stable subject before storage. APNs credentials and this hash key never enter the database or API responses.

`FEEDBACK_OPERATOR_TOKEN_SHA256` is the lowercase hex SHA-256 of the feedback bridge's bearer token (`printf %s "$TOKEN" | shasum -a 256`). Feedback routes answer 404 until it is set; the token itself stays with the bridge.

A `relay-vX.Y.Z` tag marks a Relay release that shipped. The authorized root
`production-cutover.yml` workflow deploys changed Relay releases into the existing
production deployment, using `CONVEX_DEPLOY_KEY` from the `relay-production`
environment. It verifies readiness and provenance before Web or App publication.

The production HTTP origin is `https://relay.talaria.kil.dev`.

## Feedback bridge

The feedback bridge and media sanitizer live in
[`MaudeCode/feedback-intake`](https://github.com/MaudeCode/feedback-intake)
(`ghcr.io/maudecode/feedback-bridge`). Talaria Relay continues to expose the
operator queue routes (`/v1/feedback/pending`, `/v1/feedback/queue-status`,
acknowledgement, and `feedback:pendingSignal`) that the shared bridge consumes
in `talaria` source mode.

See `MaudeCode/feedback-intake` for bridge configuration, sanitizer isolation,
and `/healthz` / `/deliveryz` deployment details.


## Remaining real-boundary proof

After Apple enables Sign in with Apple for the Talaria App ID and production configuration is installed:

1. Sign in from a physical iPhone.
2. Register an authenticated Hermes server as its owner, then enroll each Hermes profile from Talaria Settings.
3. Start concurrent Hermes sessions and arm the aggregate Live Activity.
4. Lock the phone and verify APNs update/end plus approval/input notification fallback.

See [docs/http-api.md](docs/http-api.md) for the HTTP contract and
[../web/docs/security-model.md](../web/docs/security-model.md#9-relay) for the Relay's credentials, storage and retention.
