import { v } from "convex/values";
import { reportFailureStages } from "../../bridge/delivery-status";

export const sessionPhaseValidator = v.union(
  v.literal("starting"),
  v.literal("running"),
  v.literal("waiting_for_approval"),
  v.literal("waiting_for_input"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("cancelled"),
  v.literal("stale"),
);

export const activityModeValidator = v.union(
  v.literal("per_session"),
  v.literal("all_running"),
);

export const apsEnvironmentValidator = v.union(
  v.literal("sandbox"),
  v.literal("production"),
);

// TAL-873: who started a published turn; Relay mutes a background turn's completion unless the device opts in.
export const turnOriginValidator = v.union(v.literal("user"), v.literal("background"));

export const preferencesValidator = v.object({
  liveActivitiesEnabled: v.boolean(),
  notificationsEnabled: v.boolean(),
  notificationSoundEnabled: v.optional(v.boolean()),
  notifyOnApproval: v.boolean(),
  notifyOnInput: v.boolean(),
  notifyOnCompletion: v.boolean(),
  notifyOnFailure: v.boolean(),
  // TAL-873: completion alerts for background turns; absent (an older App or device record) means off.
  notifyOnBackground: v.optional(v.boolean()),
  // TAL-2665: an owner's alert that a Talaria Web or Hermes Agent update is available; absent means off.
  notifyOnUpdateAvailable: v.optional(v.boolean()),
});

// TAL-2336: the call a Live Activity names, as the publisher sent it (`ActivityTool` in http.ts parses it).
export const activityToolValidator = v.object({
  kind: v.string(),
  target: v.string(),
  done: v.boolean(),
  failed: v.optional(v.boolean()),
  verb: v.optional(v.string()),
  app: v.optional(v.object({ name: v.string() })),
  outcome: v.optional(v.object({
    key: v.string(),
    tone: v.union(v.literal("neutral"), v.literal("error"), v.literal("attention")),
    count: v.optional(v.number()),
    value: v.optional(v.string()),
  })),
});

export const aggregateRowValidator = v.object({
  completionId: v.optional(v.string()),
  publisherId: v.string(),
  publisherLabel: v.string(),
  sessionId: v.string(),
  streamId: v.optional(v.string()),
  title: v.string(),
  phase: sessionPhaseValidator,
  status: v.string(),
  startedAt: v.optional(v.number()),
  updatedAt: v.number(),
  toolCount: v.optional(v.number()),
  activityAt: v.optional(v.number()),
  currentTool: v.optional(activityToolValidator),
  planCompleted: v.optional(v.number()),
  planTotal: v.optional(v.number()),
  workerCount: v.optional(v.number()),
  deepLink: v.string(),
  approvalHeadId: v.optional(v.string()),
});

export const aggregateValidator = v.object({
  isFinal: v.optional(v.boolean()),
  isStale: v.optional(v.boolean()),
  schemaVersion: v.literal(1),
  activeCount: v.number(),
  title: v.string(),
  subtitle: v.string(),
  updatedAt: v.number(),
  rows: v.array(aggregateRowValidator),
});

export const alertValidator = v.object({ title: v.string(), body: v.string() });

// TAL-1970: a Talaria Web agent notice, as the publisher stamped it on the session's state.
export const agentNotifyValidator = v.object({
  id: v.string(),
  title: v.string(),
  body: v.string(),
  level: v.union(v.literal("info"), v.literal("attention")),
});

export const sessionStateContentValidator = v.object({
  sessionId: v.string(),
  streamId: v.optional(v.string()),
  title: v.string(),
  phase: sessionPhaseValidator,
  activityPhase: v.optional(sessionPhaseValidator),
  startedAt: v.number(),
  updatedAt: v.number(),
  toolCount: v.optional(v.number()),
  activityAt: v.optional(v.number()),
  currentTool: v.optional(activityToolValidator),
  planCompleted: v.optional(v.number()),
  planTotal: v.optional(v.number()),
  workerCount: v.optional(v.number()),
  deepLink: v.string(),
  origin: v.optional(turnOriginValidator),
  alertEligible: v.optional(v.boolean()),
  approvalHeadId: v.optional(v.string()),
  inputHeadId: v.optional(v.string()),
  decisionReviewId: v.optional(v.string()),
  decisionReviewTitle: v.optional(v.string()),
  agentNotices: v.optional(v.array(agentNotifyValidator)),
});

export const sessionStateInputValidator = v.object({
  eventId: v.string(),
  revision: v.number(),
  ...sessionStateContentValidator.fields,
});

export const storedSessionStateValidator = v.object({
  completionId: v.optional(v.string()),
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
  currentTool: v.optional(activityToolValidator),
  planCompleted: v.optional(v.number()),
  planTotal: v.optional(v.number()),
  workerCount: v.optional(v.number()),
  deepLink: v.string(),
  expiresAt: v.number(),
  terminalExpiresAt: v.optional(v.number()),
  activityExpiresAt: v.optional(v.number()),
  origin: v.optional(turnOriginValidator),
  alertEligible: v.optional(v.boolean()),
  approvalHeadId: v.optional(v.string()),
  inputHeadId: v.optional(v.string()),
  decisionReviewId: v.optional(v.string()),
  decisionReviewTitle: v.optional(v.string()),
  agentNotices: v.optional(v.array(agentNotifyValidator)),
  receivedAt: v.number(),
});

const apnsTokenPattern = /^[0-9a-f]{64,200}$/;

/** TAL-2214: every APNs token field (device, push-to-start, activity) as lower-case hex; null for anything else. */
export function apnsToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const token = value.toLowerCase();
  return apnsTokenPattern.test(token) ? token : null;
}

// TAL-232: `background` is the silent session-started push.
export const deliveryJobKindValidator = v.union(
  v.literal("live_activity_update"),
  v.literal("live_activity_end"),
  v.literal("live_activity_start"),
  v.literal("notification"),
  v.literal("badge"),
  v.literal("background"),
);

export const apnsRequestValidator = v.object({
  token: v.string(),
  topic: v.string(),
  environment: apsEnvironmentValidator,
  pushType: v.union(v.literal("alert"), v.literal("liveactivity"), v.literal("background")),
  priority: v.union(v.literal("5"), v.literal("10")),
  payloadJson: v.string(),
  collapseId: v.optional(v.string()),
});

export const apnsDeliveryResultValidator = v.object({
  outcome: v.union(
    v.literal("delivered"),
    v.literal("permanent_failure"),
    v.literal("stale"),
  ),
  status: v.optional(v.number()),
  apnsId: v.optional(v.string()),
});

export const feedbackDeliveryFailureStageValidator = v.union(...reportFailureStages.map((stage) => v.literal(stage)));

export const feedbackAttachmentTypeValidator = v.union(
  v.literal("image/png"),
  v.literal("image/jpeg"),
  v.literal("image/heic"),
  v.literal("image/webp"),
  v.literal("video/mp4"),
  v.literal("video/quicktime"),
  v.literal("video/webm"),
);

export const feedbackPayloadValidator = v.object({
  requestId: v.string(),
  installId: v.string(),
  kind: v.union(v.literal("bug"), v.literal("feature"), v.literal("other")),
  title: v.string(),
  body: v.string(),
  client: v.object({
    platform: v.union(v.literal("web"), v.literal("ios")),
    appVersion: v.optional(v.string()),
    osVersion: v.optional(v.string()),
    deviceModel: v.optional(v.string()),
  }),
  server: v.object({
    webVersion: v.string(),
    agentVersion: v.optional(v.string()),
  }),
  diagnostics: v.optional(v.string()),
  attachments: v.optional(v.array(v.object({
    contentType: feedbackAttachmentTypeValidator,
    bytes: v.number(),
    sha256: v.string(),
  }))),
  // TAL-1972: a report an agent filed from a Talaria Web session; absent on a person's report.
  source: v.optional(v.literal("agent")),
  agent: v.optional(v.object({
    sessionId: v.string(),
    agentVersion: v.optional(v.string()),
    model: v.optional(v.string()),
  })),
});

export const feedbackAttachmentRefusalValidator = v.union(v.literal("tier"), v.literal("quota"), v.literal("disabled"));

export const feedbackTierValidator = v.union(v.literal("verified"), v.literal("unverified"));
