# Relay HTTP API v1

All bodies are JSON. User-authenticated routes use `Authorization: Bearer <relay session token>`.
User-authenticated route failures return a non-2xx status with `{ "error": "<code>" }`. Signed publisher state routes answer conflicts with their `status` result instead (below).

## Health and release identity

`GET /v1/health` retains its readiness status and adds a `release` object:
version, source revision, deployment identifier, release-set identifier and
supported `webRelay`, `appRelay` and `activityScene` capabilities. Development
checkouts report null release/deployment identities. The root release build
stamps `convex/releaseInfo.json` from its clean exact checkout with
`python3 scripts/stamp-release.py relay --version X.Y.Z --source-revision SHA --deployment-id NAME`.
That file is bundled with the deployed functions; mutable environment variables
cannot substitute a different source revision. A release is complete only after
the deployment target's health response matches the expected stamped identity.
These fields are diagnostics, not an exact peer-version requirement.
Each Relay isolate reuses its last healthy response for 60 seconds, so polling
the route cannot repeat the APNs and Apple-key checks faster than that; an
unhealthy result is rechecked on every request.

## Apple sign-in

`POST /v1/auth/apple`

```json
{
  "identityToken": "Apple identity JWT",
  "nonce": "SHA-256 nonce sent in the Apple authorization request"
}
```

The relay verifies the RS256 signature against Apple's JWKS plus issuer, audience, expiry, nonce, and token replay. It returns an opaque 30-day relay session token. End it with `DELETE /v1/auth/session`.

Two fixed one-minute budgets limit sign-in; either answers 429 `{error:"rate_limited"}`:

| Budget | Limit | Charged |
|---|---|---|
| Per client address (the first `x-forwarded-for` entry, hashed; requests without one share a budget) | 30 a minute | Every attempt with a parseable RS256 header, before any signature work |
| Relay-wide | 300 a minute | Only a token whose Apple signature and claims verified and that is not a replay |

A token whose `kid` is not in Apple's cached JWKS answers 401 before any signature check, so forged tokens never reach the relay-wide budget.

## Server registration and profile enrollment

This is the v2 contract. The relay does not accept v1 publisher credentials.

Talaria creates a ten-minute invitation with authenticated `POST /v1/pairings/publisher` with the JSON body `{"publisherId":"https://hermes.example.com"}` and passes the invitation through the authenticated Hermes API.
Relay canonicalizes the origin and returns `400 invalid_pairing` for a missing or invalid origin.
Both redemption routes return `400 invalid_invitation` for a different origin or for older invitations saved without an origin. A rejected request does not consume the invitation.
A Relay user may hold at most 5 unused, unexpired invitations; another answers `429 too_many_invitations` until one is redeemed or expires.
Pairing a new server requires an updated Talaria app. Existing pairings continue to work.
See the [shared pairing fixture](../../contracts/fixtures/relay-pairing.json).

The Hermes owner registers the server once. Hermes generates an Ed25519 key locally and redeems the invitation with an opaque profile scope:

`POST /v1/pairings/publisher/redeem`

```json
{
  "invitation": "one-time invitation",
  "publisherId": "https://hermes.example.com",
  "profileId": "opaque-server-generated-profile-scope",
  "label": "Home Hermes",
  "publicKey": "base64url raw Ed25519 public key"
}
```

The private key never leaves the Hermes machine.
Repeating server registration requires an invitation from the publisher's Relay owner and a request signed with an existing non-revoked publisher key. Relay returns `400 publisher_already_registered` if proof is missing or invalid. If the owner revoked the registration and all its keys, recovery can proceed without a signature. A successful re-registration creates a replacement key. The relay activates it on first signed publication and then revokes the previous key without changing profile grants.
Successful registration and enrollment responses include `protocolVersion: 2`. Registration also returns `profileIdPreserved`: `false` requires an exact echo of the requested scope, while `true` tells Hermes that owner key recovery retained the existing owner grant. Hermes rejects any unmarked scope mismatch before treating local configuration as valid.

A Relay user may have at most 10 active (enabled) server registrations. Registering another origin, or re-enabling a revoked one, answers `400 too_many_publishers`; re-registering an active origin still succeeds, and users already above the cap keep their registrations.

Registrations are keyed by relay owner plus server origin. Another relay user can claim the same public origin only inside their own account; that claim cannot reserve the origin, block the legitimate owner, authenticate the legitimate publisher, or receive its profile grants.

After registration, any authenticated Hermes profile can enroll. Hermes resolves the profile from its trusted session, never from a client-supplied profile name, and signs:

`POST /v1/pairings/profile/redeem`

```json
{
  "invitation": "one-time invitation",
  "publisherId": "https://hermes.example.com",
  "profileId": "opaque-server-generated-profile-scope"
}
```

The request uses publisher authentication below. One relay user receives one profile grant for a publisher. Re-enrollment may replace that user's old profile grant without rotating or replacing the server key.

When Web enables person isolation, it uses `POST /v1/pairings/publisher/redeem-device` or
`POST /v1/pairings/profile/redeem-device`. Their bodies add `deviceScoped: true`. Web resolves
the person and owner permission from its authenticated session and sets `profileId` to the
matching opaque scope. An owner who also has a person scope gets an additional
`ownerProfileId` for unowned chats. Relay echoes both fields so Web can confirm the scope
before publishing. The person ID, name, and email stay on Web.

Relay binds the grant to the signed-in Relay session that created the invitation.
Devices on the same Relay account may use different person scopes. Re-enrolling replaces
the scopes for that sign-in only. Another Relay sign-in requires its own pairing. Devices
that paired before isolation was enabled must pair again to receive isolated activity;
Web stops publishing to the old shared profile scope while isolation is on.
The first isolated enrollment on a Relay account retires its shared grant to that
publisher, including its retained completions and queued activity. If Web later disables
isolation, pair again to establish a fresh shared grant.

## Publisher authentication

Publisher requests include:

```text
X-Talaria-Key-Id
X-Talaria-Timestamp    Unix seconds, at most five minutes from relay time
X-Talaria-Nonce        Unique per request
X-Talaria-Signature    Base64url Ed25519 signature
```

The signed UTF-8 bytes are:

```text
METHOD
PATH
TIMESTAMP
NONCE
BASE64URL_SHA256_OF_EXACT_BODY
```

## Publish a complete snapshot

`PUT /v1/publishers/{publisherId}/profiles/{profileId}/snapshot`

```json
{
  "snapshotId": "stable-snapshot-id",
  "states": [
    {
      "sessionId": "session-id",
      "streamId": "optional-stream-id",
      "eventId": "stable-event-id",
      "revision": 42,
      "title": "Bounded session title",
      "phase": "completed",
      "activityPhase": "running",
      "startedAt": 1787845500000,
      "updatedAt": 1787845600000,
      "toolCount": 3,
      "activityAt": 1787845580000,
      "currentTool": { "kind": "shell", "target": "npm test", "done": false },
      "planCompleted": 2,
      "planTotal": 5,
      "workerCount": 1,
      "deepLink": "/sessions/session-id"
    }
  ]
}
```

Allowed phases are `starting`, `running`, `waiting_for_approval`, `waiting_for_input`, `completed`, `failed`, `cancelled`, and `stale`. A snapshot contains at most 500 states. Non-terminal activity has a three-minute lease refreshed by the WebUI heartbeat. Missing rows do not immediately tombstone work, so a WebUI restart cannot incorrectly end Gateway-owned work before reconciliation.

`phase` remains the foreground turn's outcome. Optional `activityPhase` uses the
same vocabulary and is the server's session-wide decision, including confirmed
delegations, notified/watched processes, and `/background` commands. Activities,
aggregate rows, transition alerts and leases use `activityPhase` when present;
older publishers fall back to `phase`. Completion history and acknowledgements
continue to use `phase` and the original `streamId`. A completed turn with
`activityPhase: "running"` therefore renders Working without ending its activity.
Unconfirmed work publishes `stale`; it never counts as confirmed active work.
Aggregates include additive `isFinal`, true only when all session work is settled,
and `isStale`, the server's decision to use the stale presentation. Clients render
these decisions, so zero confirmed active sessions with stale work cannot render
success.

For publishers supplying `activityPhase`, Relay retains the current session row
after the activity lease expires and projects it as stale. Its existing cleanup
pass records that stale state and recomputes delivery. The Relay-owned lease
timestamp is not a publisher input. Retained parent-turn history cannot replace
unconfirmed work with Done, even after that history is acknowledged. A later
publication confirms running or settled work. Publishers omitting the additive
field retain their existing row-expiration behavior.

Unconfirmed activity rows expire 24 hours after their last accepted publication.
After that retention window, the activity retires without presenting the parent's
reply as a settled session outcome. The completion inbox still retains the actual
reply outcome and its acknowledgement state. Snapshot and per-session ingestion
share a transactional limit of 500 stored session rows per user/publisher grant,
including tombstones awaiting cleanup. A request that would exceed it fails with
`too_many_states` and commits no partial updates; existing rows can still be
updated or revoked at the limit.

Each state must carry `startedAt`, the run's start in epoch milliseconds (a non-negative integer); a state without it fails the request with 400 `invalid_snapshot`, or `invalid_state` on the per-session route. Relay copies it onto the aggregate row and uses it as the native Live Activity's timer start, so the lock screen counts from the same instant as the chat.

Each state may carry `toolCount`, the tool calls the run started, and `activityAt`, the run's last phase change or tool event in epoch milliseconds; both are non-negative integers. Unlike `updatedAt`, `activityAt` does not move when the publisher republishes an unchanged run. Relay copies both onto the aggregate row and into the native Live Activity's content state, where the lock screen shows the count and how long ago the run last changed.

Each live state may carry `currentTool`, the call the run's Live Activity names: its latest running call, else its last finished one, or the call an approval holds. It has the call's server display `kind`, its redacted `target`, whether it finished (`done`) and failed (`failed: true`, absent otherwise), and, for kinds that carry them, a `verb` and an `app` with its `name`; a finished call may carry its `outcome` (`key`, `tone` of `neutral`, `error` or `attention`, and an optional integer `count` and `value`), and a held call carries `pending_approval` with `attention`. Kinds, verbs and outcome keys are 1 to 32 lower-case letters or underscores, every text at most 64 UTF-16 code units, and any other field is rejected. Relay copies it onto the aggregate row and into the native Live Activity's content state, where the App draws the call's icon and label as its transcript does. When an aggregate outgrows the Live Activity's content-state limit, Relay drops the later rows' calls before it drops any row. A state without it comes from an older publisher, and the Live Activity keeps its earlier wording.

Each state may carry `planCompleted` and `planTotal`, the run's plan as completed items of all but cancelled ones, and `workerCount`, the session's running subagents, processes and `/background` tasks; each is an integer from 0 to 9999, the plan's two travel together, and `planCompleted` never exceeds `planTotal`. A publisher that knows them sends them on every state: `planTotal: 0` means the run has no open plan (none written, every item done, or the run finished or was replaced), and `workerCount: 0` means nothing runs, so each clears what the Live Activity showed. A state without them comes from an older publisher. Relay copies all three onto the aggregate row and into the native Live Activity's content state.

Each state may carry an optional `alertEligible` boolean. Omitting it means `true`. `alertEligible: false` applies only to the exact event carrying it, including a session's first publication: the relay still persists the transition and delivers the Live Activity state silently, but produces no ordinary notification and no `alert` or sound on a Live Activity update or end. Because APNs requires an alert on push-to-start, an ineligible transition on a device with no running Live Activity defers the start, and the deferral persists on that device while the suppressed state is visible and otherwise until an eligible phase transition, an activity registration, or idle work releases it. The stored value carries forward across same-phase updates of the same run (same `streamId`) until the next phase transition or a new run, so a later heartbeat or eligibility change in the same phase never alerts or starts an activity for the already-consumed transition.

A state may carry `origin`: `user` for a turn the user started, or `background` for a turn a finished sub-agent or background process started; any other value rejects the state, and omitting it means `user`. A `completed` alert for a `background` state is sent only to a device whose `notifyOnBackground` preference is `true`; its approval, input, decision review, failure and agent notice alerts, and every Live Activity update, follow the usual rules.

A state in `waiting_for_approval` may carry `approvalHeadId`: an opaque identity of the approval at the head of the session's queue, 1 to 64 characters from `A-Z`, `a-z`, `0-9`, `_` and `-` (Talaria Web sends a 22-character SHA-256 digest of the session and approval ids). It never carries the approval's content, stays the same across snapshot retries and restarts, and changes when a different approval becomes the head. Relay keeps the run's latest head across its other phases. When both the stored and the incoming state name a head, the head decides: a new head alerts once, even while the session stays in `waiting_for_approval`, and a head Relay already saw never alerts again, including after the row went stale. A head that becomes visible while `alertEligible: false` is consumed silently, and the next head starts from its own eligibility. A pending approval notification stays deliverable through retries while its head leads, and becomes stale once another approval leads or the session leaves the approval phase. Publishers that omit the field, or Relay rows stored before it, keep phase-only alerts. A waiting aggregate row carries the head as `approvalHeadId`, and a per-session Live Activity's content state as `approvalHeadID`, so a Live Activity's Allow or Deny answers only the approval it shows; the App reads the same identity as `head_id` from Talaria Web's pending approval. Rows in any other phase omit it.

A state in `waiting_for_input` may carry `inputHeadId`: the same kind of opaque identity, 1 to 64 characters from the same alphabet, for the question at the head of the session's queue (Talaria Web sends the 22-character digest of the session and clarification ids; its `/api/clarify/pending` names the head by the same value as `head_id`). Any other value rejects the whole snapshot. It never carries the question's content. Relay remembers the latest head in the run, so each new eligible head can alert in the same phase and a heartbeat of that head cannot alert again. When either state lacks a head, Relay uses the phase change. Standalone notifications for different heads share a chat thread but have distinct collapse IDs. A queued notification stays deliverable while its head is current and eligible, subject to the device's input notification preference.

A state may carry `decisionReviewId` (`dr_` and 8 lowercase hex digits) with `decisionReviewTitle` (at most 200 characters): the session's newest Talaria Web decision review by creation, open or not, so closing a newer review never brings an older one back. Relay keeps the value the session last held, across runs. A review the stored state did not hold alerts once under `notifyOnInput`, whatever the phase did, with the title "Decision review ready", the review title as the body, `interruption-level: active` so it arrives as a standalone notification rather than on a Live Activity, and `deepLink: /decisions/<review id>`; the phase rule applies otherwise. A review that appears while `alertEligible: false` never alerts. A pending review notification stays deliverable through retries while the session still holds that review. Publishers that omit the fields keep phase-only alerts.

A state may carry `agentNotices`: up to 10 alerts the agent asked to send about the session (Talaria Web's `notify` tool), oldest first, each `{id, title, body, level}` with `id` `an_` and 16 lowercase hex digits (each once), a title of 1 to 80 and a body of 1 to 300 characters, and `level` `info` or `attention`; any other shape rejects the state. The publisher repeats a notice on the session's state until it expires and never sends it again after that. Each notice the stored state did not hold alerts once, whatever the phase did, with the agent's title and body, the session's `deepLink`, and `interruption-level: active` for `info` or `time-sensitive` for `attention`, so it always arrives as a standalone notification. It shares the chat's `thread-id` but collapses under its own `apns-collapse-id`, so it never replaces, or is replaced by, the chat's phase alerts or another notice. It ignores `alertEligible` and the run preferences: the publisher leaves an `info` notice off the state while a Talaria tab is open, and the agent asked for the alert. A queued notice stays deliverable through retries while the session state exists. Publishers that omit the field send no agent notices.

The per-session route remains available at `PUT /v1/publishers/{publisherId}/profiles/{profileId}/sessions/{sessionId}/activity` with `eventId`, `revision`, and `state`; use `state: null` to tombstone it.

Web session deletion uses its existing durable cleanup outbox to acknowledge
completion history and then publish this tombstone. Both snapshots and
tombstones reserve monotonic revisions in the same persisted publisher record,
so a restart cannot reuse a deletion's revision for a new activity.

## Announce a new session

`PUT /v1/publishers/{publisherId}/profiles/{profileId}/sessions/{sessionId}/started`

```json
{
  "version": 1,
  "eventId": "started:session-id",
  "publisherId": "https://hermes.example.com",
  "profileId": "opaque-server-generated-profile-scope",
  "sessionId": "session-id",
  "startedAt": 1787845600000
}
```

The publisher sends this once when a session first appears in an enrolled profile, whether it started in Talaria Web or in the Agent. `startedAt` is the session's start in publisher milliseconds. A retry or restart reuses the same `eventId`, so the relay may deduplicate on it. The body carries exactly these fields and nothing from the transcript: an unknown field, a value past its bound, or a `sessionId` that differs from the path answers 400. A `publisherId` or `profileId` that differs from the path answers 403, and a profile this publisher has not enrolled answers 409 with `status: "unauthorized"`. The relay acknowledges the event before delivering anything, so a push that fails never refuses it.

Each accepted event queues one silent APNs push to every enrolled device of each user whose grant names this profile, skipping a revoked device, a device whose sign-in expired, a device without a push token, and a device that excluded this publisher. The relay sends it at most once per `eventId` and device, so a retried or restarted publisher's repeat queues nothing. The push uses `apns-push-type: background` and `apns-priority: 5`, carries no alert, sound or badge, and holds only what the App needs to refresh Chats (`contracts/fixtures/relay-session-started-push.json`):

```json
{
  "aps": { "content-available": 1 },
  "event": "session_started",
  "publisherId": "https://hermes.example.com",
  "sessionId": "session-id"
}
```

Delivery is best effort: APNs may throttle or drop a background push, retries and token pruning follow the other device pushes, and the App's periodic refresh still finds the chat.

## Send a server notice

`PUT /v1/publishers/{publisherId}/profiles/{profileId}/notices/{noticeId}`

```json
{
  "version": 1,
  "kind": "update_available",
  "noticeId": "update_available:webui:web-v2.1.0",
  "publisherId": "https://hermes.example.com",
  "profileId": "opaque-server-generated-profile-scope",
  "title": "Talaria Web update available",
  "body": "Talaria Web 2.1.0 is available.",
  "deepLink": "/settings/system"
}
```

A server-level notice that belongs to no session. Talaria Web sends one when a new Talaria Web or Hermes Agent version becomes available, to every profile it enrolled, with a `noticeId` that names the target and version (`contracts/fixtures/publisher-server-notice.json`). `kind` is `update_available`, the only kind; it names the device preference that opts in. The body carries exactly these fields: an unknown field, another `kind` or `version`, a `noticeId` that differs from the path, a `noticeId` past 200, a `title` past 80 or a `body` past 300 characters, or a `deepLink` that is not a relative path answers 400. A `publisherId` or `profileId` that differs from the path answers 403, and a profile this publisher has not enrolled answers 409 with `status: "unauthorized"`. The relay acknowledges the notice before delivering anything.

Each accepted notice queues one alert to every signed-in device of the user who owns the publisher whose `notificationsEnabled` and `notifyOnUpdateAvailable` are on and that has not excluded the publisher, when that user's grant names this profile. Other users the profile is shared with receive nothing. A publisher that cannot confirm an acknowledgement should retry using the same `noticeId` and a fresh signature nonce. Relay deduplicates per publisher, notice ID and device across all enrolled profiles. For Web's `update_available:webui:` and `update_available:agent:` IDs, Relay retains the latest ID per publisher, device and target after pruning the delivery jobs. Before each attempt the relay rechecks both preferences, the exclusion and the device user's ownership. The alert uses `interruption-level: active` and a `thread-id` of its own per publisher, so it never groups with a chat's alerts, and opens `deepLink` (`contracts/fixtures/relay-server-notice-push.json`):

```json
{
  "aps": {
    "alert": { "title": "Talaria Web update available", "body": "Talaria Web 2.1.0 is available." },
    "sound": "default",
    "thread-id": "per-publisher server notice thread",
    "interruption-level": "active"
  },
  "publisherId": "https://hermes.example.com",
  "deepLink": "/settings/system"
}
```

## Device and Live Activity routes

`PUT /v1/devices/{deviceId}` upserts the signed-in user's device:

```json
{
  "label": "Talaria iPhone",
  "bundleId": "dev.kil.talaria",
  "apsEnvironment": "sandbox",
  "pushToken": "optional ordinary APNs token",
  "pushToStartToken": "optional ActivityKit push-to-start token",
  "preferences": {
    "liveActivitiesEnabled": true,
    "notificationsEnabled": false,
    "notificationSoundEnabled": true,
    "notifyOnApproval": true,
    "notifyOnInput": true,
    "notifyOnCompletion": true,
    "notifyOnFailure": true,
    "notifyOnBackground": false,
    "notifyOnUpdateAvailable": false
  }
}
```

`notifyOnBackground` is optional and defaults to `false`: completion alerts for turns a finished sub-agent or background process started (a state's `origin: "background"`) reach the device only while it is `true` and `notifyOnCompletion` is on.

`notifyOnUpdateAvailable` is optional and defaults to `false`: a server notice that an update is available reaches the device only while it is `true` and the device's user owns the publisher (see [Send a server notice](#send-a-server-notice)).

`notificationSoundEnabled` is optional and defaults to `true` for older clients and stored registrations. Set it to `false` to omit APNs sound from ordinary notifications and Live Activity start, update, and end alerts while keeping their visible content. Relay applies the device's current setting when it claims each delivery attempt, including retries.

Every APNs token field (`pushToken`, `pushToStartToken`, and `activityPushToken` below) is 64 to 200 hexadecimal characters. The relay stores it lower-cased; any other value, including one with whitespace or a `/`, answers 400 `invalid_device`. Send either device token field as `null` to clear the stored token. The relay uses `pushToStartToken` to start the aggregate Live Activity when work begins while no aggregate activity is registered.

The relay rechecks current device preferences before each queued or retried delivery attempt. Disabling ordinary notifications or an event category prevents queued ordinary alerts for that category. Disabling an event category removes the alert and sound from otherwise valid Live Activity updates, while disabling Live Activities prevents queued updates and starts. Silent end and displacement cleanup can still finish existing activities. Ordinary notification enablement does not control Live Activity alerts. Requests already accepted by APNs cannot be retracted.

For devices with ordinary notifications enabled, each ordinary alert carries `aps.badge` with the current number of chats waiting for approval or input across the device's enrolled profiles and subscribed publishers. Relay counts its current visible sessions before the Live Activity row limit. A count change also queues a badge-only push on the app's topic with push type `alert` and no banner or sound. The last waiting chat clearing sends `badge: 0` (`contracts/fixtures/relay-waiting-badge-push.json`). Relay refreshes the count before every send attempt and skips superseded badge-only jobs.

Approval, input, completion, and failure alerts show the chat title and a localized body with the server's display name (`contracts/fixtures/relay-approval-alert.json`). Standalone notifications use `loc-key` and `loc-args` on the alert. Live Activity alerts put those keys inside `alert.body`. The push-to-start fallback shows a localized line naming the server without a session count. The approval alert omits approval details such as commands and paths. A standalone approval notification for a state with `approvalHeadId` carries `aps.category: talaria.approval` and that head as top-level `approvalHeadId`, so the App's banner Deny answers only that approval; with no head it carries no category. A standalone input notification for a state with `inputHeadId` carries `aps.category: talaria.input` and that head as top-level `inputHeadId`, so the App's Reply answers only that question; with no head it carries no category. Other notifications carry no category. Approval and input alerts are Time Sensitive (`interruption-level: time-sensitive`) so they can break through Focus. On a device that can receive ordinary notifications, they always arrive as a standalone notification, even while a Live Activity runs; that transition's Live Activity update or end carries no `alert`, and a push-to-start carries its required `alert` without `sound`, so the user hears one sound. A device without notifications enabled or a notification token keeps these alerts on its Live Activity. Completion and failure alerts keep the default interruption level and sound on the Live Activity instead of a standalone notification.

Register an aggregate ActivityKit token with `PUT /v1/devices/{deviceId}/live-activities/{activityId}`:

```json
{
  "mode": "all_running",
  "attributesType": "TalariaAggregateActivityAttributes",
  "schemaVersion": 1,
  "activityPushToken": "hex ActivityKit update token",
  "seededLocally": false
}
```

Set `seededLocally` to `true` only when the foreground app created a short-lived placeholder before the publisher emitted its first state. The relay preserves that empty placeholder for 30 seconds so authoritative publisher state can repaint it.

End an activity with `DELETE /v1/devices/{deviceId}/live-activities/{activityId}` and revoke a device with `DELETE /v1/devices/{deviceId}`. Revocation disables delivery immediately and ends all existing activity registrations for that device. A token cannot be claimed by another relay user.

### Send a test notification

`POST /v1/devices/{deviceId}/test-notification` uses the signed-in user's bearer token and takes no request body. It queues one ordinary APNs alert for the requested device with the title “Talaria test notification” and the body “Relay alerts reach this device.” The alert belongs to no publisher or session. Relay still checks the device's current token and notification preferences when sending it.

| Status | Body | Meaning |
| --- | --- | --- |
| 202 | `{"status":"queued"}` | Relay queued the test. Delivery is asynchronous. |
| 401 | `{"error":"unauthorized"}` | The bearer token is missing or invalid. |
| 404 | `{"error":"not_found"}` | The device is unknown or belongs to another user. |
| 409 | `{"error":"no_push_token"}` | The device has no usable ordinary APNs registration. |
| 429 | `{"error":"rate_limited"}` | Relay queued a test for this device within 30 seconds. `Retry-After` gives the remaining wait in whole seconds, rounded up. |

## Publisher subscriptions and revocation

Existing publishers are subscribed on every device by default. List the current device's publisher state with authenticated `GET /v1/devices/{deviceId}/publisher-subscriptions`. The response includes `canRevokeKeys` for publisher owners. Owned publishers remain listed for key management after the owner removes their grant.

Subscribe or unsubscribe only that device with authenticated `PUT /v1/devices/{deviceId}/publisher-subscriptions`:

```json
{
  "publisherId": "https://hermes.example.com",
  "subscribed": false
}
```

An unsubscribed publisher is excluded from that device's aggregate snapshots, ActivityKit delivery, and notifications. Other devices remain subscribed. Register the device with `PUT /v1/devices/{deviceId}` first; otherwise the relay returns 404 `device_not_registered`.

Revoke the signed-in relay account's profile grant with authenticated `DELETE /v1/publisher-enrollment?publisherId=https%3A%2F%2Fhermes.example.com`. Revocation retires only that account's states and recomputes its devices. The registered publisher, signing key, and other profile grants remain active.

An authenticated publisher owner can revoke all current keys with
`DELETE /v1/publisher-keys?publisherId=https%3A%2F%2Fhermes.example.com`.
Relay disables publishing for that owner and origin until the server registers
again with a freshly issued invitation. Grants remain in place. A caller
without a publisher registration for that origin receives `404 publisher_not_owned`.

## Foreground snapshot

`GET /v1/activity-snapshot?mode=all_running` also requires `X-Talaria-Device-Id`. Add `includeWaitingCount=true` to request the device-wide `waitingCount` along with `aggregate`. The count includes chats waiting for approval or input across the device's subscriptions before activity rows are capped. An empty snapshot returns `waitingCount: 0` when requested. The App uses the count when it refreshes the icon badge. APNs updates the badge while the App is suspended.


## Retained completions

A terminal run is retained as semantic content until explicitly acknowledged, or
for 30 days after it was first recorded if no device acknowledges it. An
existing Live Activity receives an `update` containing Done/Failed/Cancelled;
terminal-only content does not initiate a remote start or repeated keepalive pushes.
Active sessions take display priority. The bounded activity displays one outcome
per session; the paginated inbox retains every run independently of session expiry.
ActivityKit may still expire or dismiss the on-device activity.

`GET /v1/activity-completions` requires the normal bearer credential and
`X-Talaria-Device-Id`. It returns `{completions:[{id,row}],cursor}` with at most 100
records per page. Pass the returned non-null cursor as `?cursor=...` to continue.
Empty pages may still have a cursor when publisher exclusions hide their records.

`POST /v1/activity-completions/acknowledge` uses the same authentication and accepts
`{ids:[...]}` (at most 100 observed completion IDs). Success returns `{ok:true}`.
Acknowledgement is account-wide for those exact records; it does not clear running
work, later runs or another user's/profile's results. Retries are idempotent.
Acknowledgement tombstones prevent later terminal snapshots from reviving a result
and are deleted seven days after the run's completion was first recorded.
Revoked/expired devices, excluded publishers and obsolete profile grants are denied.
Revoking a publisher deletes its completions, and cleanup deletes any completion
whose grant is gone or was re-enrolled for another owner or profile.

A publisher reports that a session was viewed in its own client with the signed
`PUT /v1/publishers/{publisherId}/profiles/{profileId}/sessions/{sessionId}/viewed`
and body `{ "through": 1787845600000 }` (Unix milliseconds). The relay acknowledges
every pending completion of that profile's grants for the session whose `updatedAt`
is at or before `through` (both on the publisher's clock), and returns
`{status:"accepted",acknowledged:N}` with the number it acknowledged. One request
acknowledges up to 4,000 completions; the relay acknowledges the rest right after
the response, without counting them in `N`, so the publisher never resends the view.
Running work and later runs are untouched.
A replayed nonce returns 409 and changes nothing.

A completion uses the publisher's stream ID as its durable run identity. Legacy
streamless publishers are grouped by the observed session lifecycle; publishers
should provide a stable stream ID to distinguish runs after session-state expiry.
The additive row fields `streamId` and `completionId` may be ignored by old clients.
New completion UI requires this relay release; deploy the relay before the app.

Current-session activity registration also accepts an optional `streamId`. New
clients provide it to pin the Activity to its original run. Later runs do not
replace or repaint retained cards for another stream; explicit acknowledgement
clears each finished run. Registrations without this field retain legacy
single-card replacement behavior.

## Feedback reports

Pending reports with App diagnostics expose `hasDiagnosticReports`. The operator token can fetch the JSON from `GET /v1/feedback/{reportId}/diagnostic-reports`. Diagnostic reports require a verified publisher, use the shared attachment byte limits and respect the attachment kill switch. The bridge attaches the JSON to the ticket before acknowledgement. Relay removes its copy on acknowledgement or pending-report expiry.

Talaria Web servers forward user bug reports and feature requests to Relay. An
in-cluster operator bridge pulls them from the queue below; clients never hold
a tracker credential. Every feedback route answers 404 until the deployment sets
`FEEDBACK_OPERATOR_TOKEN_SHA256`.

`POST /v1/feedback` accepts at most 32 KiB of report metadata plus optional App diagnostic reports, capped at 10 summaries and 2 MiB of UTF-8 JSON. The shared example is
`contracts/fixtures/feedback-report.json`.

```json
{
  "requestId": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "installId": "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
  "kind": "bug",
  "title": "Composer loses the draft after reconnecting",
  "body": "Plain-text description",
  "client": { "platform": "web", "appVersion": "1.4.0", "osVersion": "macOS 26.1", "deviceModel": "Mac" },
  "server": { "webVersion": "1.4.0", "agentVersion": "0.9.2" },
  "diagnostics": "optional plain text",
  "attachments": [
    { "contentType": "image/png", "bytes": 48213, "sha256": "<64 lowercase hex>" }
  ]
}
```

| Field | Rule |
|---|---|
| `requestId`, `installId` | UUID |
| `kind` | `bug`, `feature`, or `other` |
| `title` | 1–120 characters |
| `body` | 1–8000 characters |
| `client.platform` | `web` or `ios` |
| `client.appVersion`, `client.osVersion`, `client.deviceModel` | optional, 1–64 characters |
| `client.diagnosticReports` | optional projected MetricKit summaries with kind, UTC start/end, build and string frames |
| `server.webVersion` | 1–64 characters |
| `server.agentVersion` | optional, 1–64 characters |
| `diagnostics` | optional, 1–16384 characters |
| `attachments` | optional, 1–5 entries of exactly `{contentType, bytes, sha256}` |
| `attachments[].contentType` | `image/png`, `image/jpeg`, `image/heic`, `image/webp`, `video/mp4`, `video/quicktime`, or `video/webm` |
| `attachments[].bytes` | integer, 1 to 10,000,000 for images or 20,000,000 for video; at most one video per report |
| `attachments[].sha256` | SHA-256 of the file, 64 lowercase hex characters |
| `source`, `agent` | optional and together: `source` is `agent` and `agent` exactly `{sessionId, agentVersion?, model?}` for a report an agent filed from a Web session (`contracts/fixtures/feedback-report-agent.json`) |
| `agent.sessionId`, `agent.model` | 1–128 characters; `model` optional |
| `agent.agentVersion` | optional, 1–64 characters |

`contracts/fixtures/feedback-attachment-limits.json` is the single table of
attachment types, sizes, counts, the 120-second video limit (enforced by the
operator bridge's sanitizer, which parses media), and which tier may attach which kind.

Strings must not be blank. Optional fields are omitted, not `null`. Relay stores
the text as given and never renders or interprets it. An unknown field at any
level, a value past its bound, or an invalid enum answers 400
`{error:"invalid_feedback"}`; an oversize body answers 400
`{error:"body_too_large"}`.

A request carrying any [publisher authentication](#publisher-authentication)
header is a **verified** submission: Relay identifies the registered publisher
from `X-Talaria-Key-Id` and checks the signature over path `/v1/feedback`, the
timestamp window, and nonce replay. Any failure answers 401 and stores nothing;
it never falls back to the unverified tier. A request without those headers is
**unverified**.

| Budget | Limit |
|---|---|
| Verified, per publisher registration (owner and origin) | 20 an hour |
| Verified, per Relay owner across all its origins | 20 an hour |
| Unverified, per `installId` | 5 an hour |
| Unverified, all installs | 200 a day |
| Every tier | 1000 a day |

Windows are fixed and start at their first accepted report. An exhausted budget
answers 429 `{error:"rate_limited"}` with `Retry-After` in seconds, and a refused
report charges no budget.

Success answers 202 `{reportId}`. Resending the same `requestId` with the same
payload returns the original `reportId` without charging a budget; the same
`requestId` with a different payload, including a different attachment
manifest, answers 409 `{error:"idempotency_conflict"}`.

### Attachments

A report with `attachments` answers 202 with one admission per manifest entry:

```json
{
  "reportId": "opaque-report-id",
  "attachments": [
    { "index": 0, "status": "accepted", "uploadToken": "base64url", "expiresAt": 1787847400000 },
    { "index": 1, "status": "refused", "reason": "tier" }
  ]
}
```

An attachment is refused, and the report still accepted, for one of these
reasons. A refused attachment charges no budget.

| Reason | When |
|---|---|
| `tier` | the report is unverified; only verified reports may attach files, up to five images or four images and one video |
| `quota` | its declared bytes would exceed a byte budget below, or take stored attachment bytes past 2 GB |
| `disabled` | the deployment sets `FEEDBACK_ATTACHMENTS_DISABLED=1` |

| Byte budget (declared bytes of accepted attachments) | Limit |
|---|---|
| Verified, per publisher registration | 200 MB a day |
| Verified, per Relay owner across all its origins | 200 MB a day |
| All publishers | 600 MB a day and 6 GB per 30 days |

Upload each accepted file with
`PUT /v1/feedback/{reportId}/attachments/{index}`, `Authorization: Bearer
<uploadToken>`, and a `Content-Length` equal to the declared `bytes`. The token
is valid until `expiresAt`, 30 minutes after admission, and is consumed when the
file is stored. Success answers 200 `{reportId, index, status:"stored"}`.

| Answer | When |
|---|---|
| 400 `{error:"invalid_attachment"}` | `Content-Length` is missing or differs from `bytes`, or the body's length, SHA-256, or leading bytes do not match the declared type; nothing is stored and the token stays valid for a retry |
| 401 `{error:"unauthorized"}` | the token is missing, wrong, belongs to another attachment, or was already used |
| 410 `{error:"upload_expired"}` | the upload window closed |
| 503 `{error:"attachments_disabled"}` | the kill switch is set |

The leading bytes must be the PNG signature, JPEG `FF D8 FF`, WebP
`RIFF....WEBP`, the WebM EBML header `1A 45 DF A3`, or for HEIC, MP4, and
QuickTime an `ftyp` box whose major brand belongs to that type.

Resending the same submission reissues a token, with the original `expiresAt`,
for each attachment still awaiting upload and invalidates the previous one;
stored attachments answer `{index, status:"stored"}` and closed windows
`{index, status:"missing"}`.

### Operator queue

Operator routes require `Authorization: Bearer <token>`, where the SHA-256
of the token, as lowercase hex, equals `FEEDBACK_OPERATOR_TOKEN_SHA256`. A
missing or wrong token answers 401.

`GET /v1/feedback/pending?limit=50` returns at most `limit` (1–50, default 50)
eligible pending reports in queue order:

```json
{
  "reports": [
    {
      "reportId": "opaque-report-id",
      "tier": "verified",
      "publisherId": "https://hermes.example.com",
      "createdAt": 1787845600000,
      "payload": { "requestId": "…", "kind": "bug", "title": "…" },
      "attachments": [
        { "index": 0, "contentType": "image/png", "bytes": 48213, "sha256": "…", "status": "stored" },
        { "index": 1, "contentType": "video/mp4", "bytes": 9000000, "sha256": "…", "status": "refused", "reason": "tier" }
      ]
    }
  ]
}
```

`publisherId` is present only for verified reports. Another `limit` answers 400
`{error:"invalid_limit"}`. A report with attachments joins the queue once each
accepted file is stored or its upload window closes; a file never uploaded is
listed as `missing`. `attachments` is empty for a text-only report. Reports
start in submission order.

`GET /v1/feedback/queue-status` returns operator-only delivery metadata.
`oldestPendingCreatedAt` is the oldest pending report's creation time in Unix
milliseconds, including reports deferred for retry. `lastSuccessfulDeliveryAt`
is the latest acknowledgement time in the same unit and survives report pruning. `failureStage`
is a recorded failure stage from a report that is still pending. Each field is
`null` when Relay has no matching record. The response contains no report IDs,
contents or attachments.

After a failed delivery, the bridge calls `POST /v1/feedback/{reportId}/defer`.
It returns 204 for a known report and 404 for an unknown one. A pending report
leaves the eligible queue for 120 seconds, then rejoins according to its retry
time. A repeat during that window leaves the original retry time in place.
The optional JSON `failureStage` records `sanitization`, `ticket_creation`,
`attachment_transfer`, or `acknowledgement` for queue status. Unsupported stages
answer 400. Deferral preserves the report and its attachments for the next
attempt.

Outside HTTP, the Convex query `feedback:pendingSignal({token})` returns the IDs
of the same first 50 eligible reports and nothing else. The bridge subscribes to
it over the Convex client WebSocket to learn when reports become eligible. The
query uses the same token rule. A wrong token or an unset hash fails it with
`unauthorized`.

Acknowledging a report deletes its files, so the bridge must copy them first. A
bridge that predates attachments acknowledges without copying; deploy one that
copies them before any client sends attachments, or set
`FEEDBACK_ATTACHMENTS_DISABLED=1` until then.

`GET /v1/feedback/{reportId}/attachments/{index}` returns a stored file as
`application/octet-stream` with `X-Content-Type-Options: nosniff`, or 404 when
it is not stored.

`POST /v1/feedback/{reportId}/ack` with exactly `{ "ticketKey": "TAL-123" }`
marks the report delivered and removes it from the pending list. It returns
`{reportId, ticketKey, status:"delivered"}`; repeating it with the same key does
the same. A different key for a delivered report answers 409
`{error:"ticket_key_conflict"}`, an unknown report 404, and a malformed key 400
`{error:"invalid_ticket_key"}`.

Acknowledging a report deletes its stored files at once. Cleanup deletes
delivered reports seven days after delivery and pending reports 30 days after
submission; it deletes the files of a pending report seven days after
submission and lists them as `missing`.
