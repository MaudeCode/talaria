import { v, type GenericValidator, type VObject } from "convex/values";
import { reportFailureStages } from "../../bridge/delivery-status";
import { sessionPhases } from "./model";

// TAL-2985: each shape below is defined once; `lib/model.ts` infers its types from these and `schema.ts` stores them.
export const sessionPhaseValidator = v.union(...sessionPhases.map((phase) => v.literal(phase)));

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
  // Older registrations omit this field and keep the default APNs sound.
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

/**
 * TAL-2336: the call a Live Activity names, with its transcript row's display fields, each string at most 64 characters:
 * its server display `kind`, `target`, whether it finished (`done`) or failed (`failed`), a `verb` and `app` for kinds that carry one, and its
 * `outcome`. The App words and draws it; Relay only bounds and copies it (`parseActivityTool` in http.ts parses it).
 */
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
  // TAL-1463: the approval this row waits on, so the App answers only the approval the activity shows.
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

// TAL-1970: a Talaria Web agent notice, as the publisher stamped it on the session's state; one the stored state did
// not hold alerts once.
export const agentNotifyValidator = v.object({
  id: v.string(),
  title: v.string(),
  body: v.string(),
  level: v.union(v.literal("info"), v.literal("attention")),
});

// The state a publisher sends for one session, without its event envelope.
export const sessionStateContentValidator = v.object({
  sessionId: v.string(),
  streamId: v.optional(v.string()),
  title: v.string(),
  phase: sessionPhaseValidator,
  activityPhase: v.optional(sessionPhaseValidator),
  startedAt: v.number(),
  updatedAt: v.number(),
  // TAL-874: tool calls the run started, counted by the publisher.
  toolCount: v.optional(v.number()),
  // TAL-874: the run's last phase change or tool event, in epoch milliseconds.
  activityAt: v.optional(v.number()),
  // TAL-2336: the call the run's Live Activity names: its latest running call, else its last finished one.
  currentTool: v.optional(activityToolValidator),
  // TAL-1422: the run's plan, completed items of all but cancelled ones; 0 of 0 while it has none open.
  planCompleted: v.optional(v.number()),
  planTotal: v.optional(v.number()),
  // TAL-1422: the session's running workers (subagents, processes, `/background` tasks); 0 clears the count.
  workerCount: v.optional(v.number()),
  deepLink: v.string(),
  origin: v.optional(turnOriginValidator),
  alertEligible: v.optional(v.boolean()),
  // The latest approval queue head this run made visible; it outlives the approval phase within the run.
  approvalHeadId: v.optional(v.string()),
  // TAL-1469: the question queue head while the session waits for input, an opaque digest like `approvalHeadId`.
  inputHeadId: v.optional(v.string()),
  // TAL-1966: the session's newest decision review by creation; a review the state did not hold before alerts once.
  decisionReviewId: v.optional(v.string()),
  decisionReviewTitle: v.optional(v.string()),
  // TAL-1970: the session's recent agent notices.
  agentNotices: v.optional(v.array(agentNotifyValidator)),
});

// A published state with its event envelope, as a snapshot carries it.
export const sessionStateInputValidator = sessionStateContentValidator.extend({
  eventId: v.string(),
  revision: v.number(),
});

// The state delivery reads: a published one with its publisher and expiry, or a retained completion (`completionId`,
// which may lack `startedAt`).
export const sessionStateValidator = sessionStateInputValidator.omit("startedAt").extend({
  completionId: v.optional(v.string()),
  scopeId: v.optional(v.string()),
  deleted: v.optional(v.boolean()),
  publisherId: v.string(),
  publisherLabel: v.string(),
  startedAt: v.optional(v.number()),
  expiresAt: v.number(),
  terminalExpiresAt: v.optional(v.number()),
  activityExpiresAt: v.optional(v.number()),
});

// The state Relay hands between its functions; a `sessionStates` row is this without `completionId`, plus its
// bookkeeping fields.
export const storedSessionStateValidator = sessionStateValidator.omit("deleted").extend({
  deleted: v.boolean(),
  receivedAt: v.number(),
});

/** TAL-2985: the fields `validator` declares, copied from a value that may carry more, such as a document's own. */
export function pickFields<T extends object>(
  validator: VObject<T, Record<string, GenericValidator>>,
  value: NoInfer<T>,
): T {
  return Object.fromEntries(
    Object.keys(validator.fields).filter((key) => key in value).map((key) => [key, (value as Record<string, unknown>)[key]]),
  ) as T;
}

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
