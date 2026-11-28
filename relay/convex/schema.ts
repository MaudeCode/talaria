import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

import {
  activityModeValidator,
  activityToolValidator,
  agentNotifyValidator,
  aggregateValidator,
  apnsRequestValidator,
  apsEnvironmentValidator,
  deliveryJobKindValidator,
  preferencesValidator,
  sessionPhaseValidator,
  turnOriginValidator,
  aggregateRowValidator,
  feedbackAttachmentRefusalValidator,
  feedbackAttachmentTypeValidator,
  feedbackDeliveryFailureStageValidator,
  feedbackPayloadValidator,
  feedbackTierValidator,
} from "./lib/validators";

export default defineSchema({
  relayUsers: defineTable({
    userId: v.string(),
    appleSubjectHash: v.string(),
    disabledAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_id", ["userId"])
    .index("by_apple_subject_hash", ["appleSubjectHash"]),

  userSessions: defineTable({
    userId: v.string(),
    sessionId: v.string(),
    tokenHash: v.string(),
    expiresAt: v.number(),
    revokedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_token_hash", ["tokenHash"])
    .index("by_user_id_and_session_id", ["userId", "sessionId"])
    .index("by_expires_at", ["expiresAt"]),

  appleIdentityTokens: defineTable({
    tokenHash: v.string(),
    expiresAt: v.number(),
    createdAt: v.number(),
  })
    .index("by_token_hash", ["tokenHash"])
    .index("by_expires_at", ["expiresAt"]),

  authRateLimits: defineTable({
    key: v.string(),
    windowStartedAt: v.number(),
    attempts: v.number(),
  })
    .index("by_key", ["key"])
    .index("by_window_started_at", ["windowStartedAt"]),

  appleJwksCache: defineTable({
    key: v.string(),
    keysJson: v.optional(v.string()),
    expiresAt: v.number(),
    refreshLeaseUntil: v.number(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  publisherInvitations: defineTable({
    userId: v.string(),
    relaySessionId: v.optional(v.string()),
    publisherId: v.optional(v.string()),
    tokenHash: v.string(),
    expiresAt: v.number(),
    consumedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_token_hash", ["tokenHash"])
    .index("by_expires_at", ["expiresAt"])
    .index("by_user_id_and_expires_at", ["userId", "expiresAt"]),

  publishers: defineTable({
    version: v.optional(v.number()),
    userId: v.optional(v.string()),
    ownerUserId: v.optional(v.string()),
    publisherId: v.string(),
    label: v.string(),
    enabled: v.boolean(),
    keysRevokedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_version_and_owner_user_id_and_publisher_id", ["version", "ownerUserId", "publisherId"])
    .index("by_version_and_owner_user_id_and_enabled", ["version", "ownerUserId", "enabled"]),

  publisherKeys: defineTable({
    version: v.optional(v.number()),
    userId: v.optional(v.string()),
    ownerUserId: v.optional(v.string()),
    publisherId: v.string(),
    keyId: v.string(),
    publicKey: v.string(),
    activatedAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_version_and_owner_user_id_and_publisher_id", ["version", "ownerUserId", "publisherId"])
    .index("by_owner_origin_revocation_and_creation", ["version", "ownerUserId", "publisherId", "revokedAt", "createdAt"])
    .index("by_activated_at_and_created_at", ["activatedAt", "createdAt"])
    .index("by_revoked_at", ["revokedAt"])
    .index("by_version_and_key_id", ["version", "keyId"])
    .index("by_key_id", ["keyId"]),

  publisherNonces: defineTable({
    version: v.optional(v.number()),
    userId: v.optional(v.string()),
    ownerUserId: v.optional(v.string()),
    publisherId: v.string(),
    nonce: v.string(),
    expiresAt: v.number(),
    createdAt: v.number(),
  })
    .index("by_version_and_owner_user_id_and_publisher_id_and_nonce", ["version", "ownerUserId", "publisherId", "nonce"])
    .index("by_expires_at", ["expiresAt"]),

  publisherGrants: defineTable({
    userId: v.string(),
    publisherOwnerUserId: v.string(),
    publisherId: v.string(),
    profileId: v.string(),
    scopeId: v.optional(v.string()),
    relaySessionIds: v.optional(v.array(v.string())),
    retiredAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_id_and_publisher_id", ["userId", "publisherId"])
    .index("by_user_id_and_publisher_id_and_scope_id", ["userId", "publisherId", "scopeId"])
    .index("by_publisher_owner_user_id_and_publisher_id_and_profile_id", ["publisherOwnerUserId", "publisherId", "profileId"])
    .index("by_publisher_profile_and_retirement", ["publisherOwnerUserId", "publisherId", "profileId", "retiredAt"]),

  devices: defineTable({
    userId: v.string(),
    sessionId: v.optional(v.string()),
    sessionExpiresAt: v.optional(v.number()),
    deviceId: v.string(),
    label: v.string(),
    bundleId: v.optional(v.string()),
    apsEnvironment: v.optional(apsEnvironmentValidator),
    pushToken: v.optional(v.string()),
    pushToStartToken: v.optional(v.string()),
    pushToStartIssuedAt: v.optional(v.number()),
    pushToStartDeferredAt: v.optional(v.number()),
    lastTestNotificationAt: v.optional(v.number()),
    preferences: preferencesValidator,
    revokedAt: v.optional(v.number()),
    activityCleanupAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_id_and_device_id", ["userId", "deviceId"])
    .index("by_user_id_and_session_id", ["userId", "sessionId"])
    .index("by_push_token", ["pushToken"])
    .index("by_push_to_start_token", ["pushToStartToken"])
    .index("by_revoked_at", ["revokedAt"])
    .index("by_user_id_and_updated_at", ["userId", "updatedAt"]),

  devicePublisherExclusions: defineTable({
    userId: v.string(),
    deviceId: v.string(),
    publisherId: v.string(),
    createdAt: v.number(),
  })
    .index("by_user_id_and_device_id_and_publisher_id", ["userId", "deviceId", "publisherId"])
    .index("by_user_id_and_publisher_id_and_device_id", ["userId", "publisherId", "deviceId"]),

  sessionStates: defineTable({
    version: v.optional(v.number()),
    userId: v.string(),
    profileId: v.optional(v.string()),
    scopeId: v.optional(v.string()),
    deleted: v.boolean(),
    publisherId: v.string(),
    publisherLabel: v.string(),
    sessionId: v.string(),
    streamId: v.optional(v.string()),
    eventId: v.string(),
    revision: v.number(),
    title: v.string(),
    phase: sessionPhaseValidator,
    activityPhase: v.optional(sessionPhaseValidator),
    startedAt: v.optional(v.number()),
    updatedAt: v.number(),
    toolCount: v.optional(v.number()),
    activityAt: v.optional(v.number()),
    // TAL-2336: the call the run's Live Activity names.
    currentTool: v.optional(activityToolValidator),
    planCompleted: v.optional(v.number()),
    planTotal: v.optional(v.number()),
    workerCount: v.optional(v.number()),
    deepLink: v.string(),
    expiresAt: v.number(),
    terminalExpiresAt: v.optional(v.number()),
    activityExpiresAt: v.optional(v.number()),
    runKey: v.optional(v.string()),
    origin: v.optional(turnOriginValidator),
    alertEligible: v.optional(v.boolean()),
    // The latest approval queue head this run made visible; it outlives the approval phase within the run.
    approvalHeadId: v.optional(v.string()),
    // TAL-1469: the question queue head while the session waits for input, so a notification's Reply answers only it.
    inputHeadId: v.optional(v.string()),
    lastInputHeadId: v.optional(v.string()),
    // TAL-1966: the session's newest decision review by creation; a review the state did not hold before alerts once.
    decisionReviewId: v.optional(v.string()),
    decisionReviewTitle: v.optional(v.string()),
    // TAL-1970: the session's recent agent notices; each one the state did not hold before alerts once.
    agentNotices: v.optional(v.array(agentNotifyValidator)),
    receivedAt: v.number(),
  })
    .index("by_user_id_and_publisher_id_and_session_id", ["userId", "publisherId", "sessionId"])
    .index("by_version_and_user_id_and_publisher_id_and_session_id", ["version", "userId", "publisherId", "sessionId"])
    .index("by_version_user_publisher_scope_session", ["version", "userId", "publisherId", "scopeId", "sessionId"])
    .index("by_user_id_and_expires_at", ["userId", "expiresAt"])
    .index("by_version_and_user_id_and_expires_at", ["version", "userId", "expiresAt"])
    .index("by_activity_expires_at", ["activityExpiresAt"])
    .index("by_expires_at", ["expiresAt"]),

  completions: defineTable({
    userId: v.string(),
    grantId: v.id("publisherGrants"),
    publisherOwnerUserId: v.string(),
    profileId: v.string(),
    runKey: v.string(),
    revision: v.optional(v.number()),
    activityPhase: v.optional(sessionPhaseValidator),
    acknowledged: v.boolean(),
    row: aggregateRowValidator,
  })
    .index("by_grant_id_and_run_key", ["grantId", "runKey"])
    .index("by_grant_id_and_session_id_and_acknowledged", ["grantId", "row.sessionId", "acknowledged"])
    .index("by_user_id_and_acknowledged", ["userId", "acknowledged"])
    .index("by_acknowledged", ["acknowledged"]),

  pruneCursors: defineTable({
    table: v.string(),
    cursor: v.string(),
  }).index("by_table", ["table"]),

  // Singleton lease: the one cleanup pass chain allowed to continue a full batch.
  pruneDrains: defineTable({
    generation: v.number(),
    scheduledId: v.optional(v.id("_scheduled_functions")),
  }),

  liveActivities: defineTable({
    userId: v.string(),
    deviceId: v.string(),
    relaySessionId: v.optional(v.string()),
    activityId: v.string(),
    mode: activityModeValidator,
    publisherId: v.optional(v.string()),
    sessionId: v.optional(v.string()),
    streamId: v.optional(v.string()),
    attributesType: v.string(),
    schemaVersion: v.number(),
    activityPushToken: v.string(),
    lastAggregate: v.optional(aggregateValidator),
    lastDeliveryAt: v.optional(v.number()),
    emptyStateLeaseUntil: v.optional(v.number()),
    endedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_id_and_device_id_and_activity_id", ["userId", "deviceId", "activityId"])
    .index("by_activity_push_token", ["activityPushToken"])
    .index("by_user_id_and_device_id_and_mode_and_ended_at", ["userId", "deviceId", "mode", "endedAt"])
    .index("by_open_device_run", ["userId", "deviceId", "mode", "endedAt", "publisherId", "sessionId", "streamId"])
    .index("by_user_id_and_mode_and_ended_at", ["userId", "mode", "endedAt"])
    .index("by_ended_at", ["endedAt"]),

  deliveryJobs: defineTable({
    userId: v.string(),
    deviceId: v.string(),
    activityId: v.optional(v.string()),
    sourcePublisherId: v.optional(v.string()),
    sourceSessionId: v.optional(v.string()),
    // An approval alert stays deliverable, through retries, while this head is still the session's head.
    sourceApprovalHeadId: v.optional(v.string()),
    sourceInputHeadId: v.optional(v.string()),
    // TAL-1966: a decision review alert stays deliverable while the session still holds this review.
    sourceDecisionReviewId: v.optional(v.string()),
    // TAL-1970: an agent notice alert stays deliverable through retries while its session state exists.
    sourceAgentNotifyId: v.optional(v.string()),
    // TAL-2665: a server notice alert stays deliverable while its device opts in and its user owns the publisher.
    sourceServerNoticeId: v.optional(v.string()),
    // TAL-232: the enrollment a session-started push came from; re-enrolling the publisher elsewhere drops the push.
    sourcePublisherOwnerUserId: v.optional(v.string()),
    sourceProfileId: v.optional(v.string()),
    sourceScopeId: v.optional(v.string()),
    kind: deliveryJobKindValidator,
    expectedToken: v.string(),
    stateFingerprint: v.string(),
    request: apnsRequestValidator,
    aggregate: v.optional(aggregateValidator),
    status: v.union(
      v.literal("queued"),
      v.literal("running"),
      v.literal("done"),
      v.literal("dead"),
      v.literal("stale"),
    ),
    attemptCount: v.number(),
    lastError: v.optional(v.string()),
    apnsStatus: v.optional(v.number()),
    apnsId: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_id_and_activity_id_and_state_fingerprint_and_status", ["userId", "activityId", "stateFingerprint", "status"])
    // Session-started pushes use the prefix without status to also see finished jobs.
    .index("by_user_id_and_device_id_and_state_fingerprint_and_status", ["userId", "deviceId", "stateFingerprint", "status"])
    .index("by_user_id_and_device_id_and_kind", ["userId", "deviceId", "kind"])
    .index("by_status_and_updated_at", ["status", "updatedAt"]),

  // The current notice survives job pruning, with one receipt per update target and recipient.
  serverNoticeReceipts: defineTable({
    userId: v.string(),
    publisherId: v.string(),
    deviceId: v.string(),
    target: v.union(v.literal("webui"), v.literal("agent")),
    noticeId: v.string(),
    receivedAt: v.number(),
  }).index("by_user_id_and_publisher_id_and_device_id_and_target", ["userId", "publisherId", "deviceId", "target"]),

  // `requestId` is unique: the submit mutation reads it before inserting in the same transaction.
  feedbackReports: defineTable({
    requestId: v.string(),
    payloadHash: v.string(),
    tier: feedbackTierValidator,
    publisherId: v.optional(v.string()),
    installHash: v.string(),
    payload: feedbackPayloadValidator,
    hasDiagnosticReports: v.optional(v.boolean()),
    // `uploading` while an accepted attachment awaits its upload; it becomes `pending` when the window closes.
    status: v.union(v.literal("uploading"), v.literal("pending"), v.literal("delivered")),
    ticketKey: v.optional(v.string()),
    createdAt: v.number(),
    deliveredAt: v.optional(v.number()),
    queuedAt: v.optional(v.number()),
    retryAt: v.optional(v.number()),
    deliveryFailureStage: v.optional(feedbackDeliveryFailureStageValidator),
  })
    .index("by_request_id", ["requestId"])
    .index("by_status_and_created_at", ["status", "createdAt"])
    .index("by_status_and_delivery_failure_stage", ["status", "deliveryFailureStage"])
    .index("by_status_and_retry_at_and_queued_at_and_created_at", ["status", "retryAt", "queuedAt", "createdAt"])
    .index("by_status_and_delivered_at", ["status", "deliveredAt"]),

  // Acknowledgement advances this singleton without retaining the delivered report.
  feedbackDeliveryState: defineTable({ lastSuccessfulDeliveryAt: v.number() }),

  feedbackDiagnosticChunks: defineTable({
    reportId: v.id("feedbackReports"),
    index: v.number(),
    bytes: v.bytes(),
  }).index("by_report_and_index", ["reportId", "index"]),

  // One row per manifest entry. `tokenHash` is the SHA-256 hex of the upload bearer, cleared once stored.
  feedbackAttachments: defineTable({
    reportId: v.id("feedbackReports"),
    index: v.number(),
    contentType: feedbackAttachmentTypeValidator,
    bytes: v.number(),
    sha256: v.string(),
    status: v.union(v.literal("awaiting"), v.literal("stored"), v.literal("missing"), v.literal("refused")),
    reason: v.optional(feedbackAttachmentRefusalValidator),
    tokenHash: v.optional(v.string()),
    uploadExpiresAt: v.optional(v.number()),
    storageId: v.optional(v.id("_storage")),
    createdAt: v.number(),
  })
    .index("by_report_id_and_index", ["reportId", "index"])
    .index("by_status_and_created_at", ["status", "createdAt"]),

  // A single row: bytes of every stored attachment blob, for the live-storage ceiling.
  feedbackAttachmentUsage: defineTable({ storedBytes: v.number() }),
});
