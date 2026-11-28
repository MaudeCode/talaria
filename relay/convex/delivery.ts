import { v, type Infer } from "convex/values";

import { retainedStates } from "./completions";
import { grantsForProfile } from "./publishers";
import { sha256 } from "./lib/crypto";
import { isPublisherStateVisible, publisherForGrant, visiblePublisherStates } from "./lib/publisherVisibility";
import { grantAllowsSession, grantForScope, scopedState, sessionScopes } from "./lib/publisherScopes";
import { activityPhase, isCurrentActivityState, isTerminalPhase } from "./lib/model";
import { internal } from "./_generated/api";
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import {
  aggregateFingerprint,
  alertForState,
  agentNotifyAlerts,
  alertForTransition,
  countWaitingSessions,
  isAttentionTransition,
  makeAggregate,
  rowForState,
  serverNoticeAllowed,
  shouldUpdateAggregate,
} from "./lib/aggregate";
import {
  liveActivityAlert,
  nativeSessionRequest,
  makeBadgePush,
  makeLiveActivityEnd,
  makeLiveActivityStart,
  makeLiveActivityUpdate,
  makeNotification,
  makeSessionStartedPush,
  omitApnsSound,
  withBadge,
  type ApnsRequest,
} from "./lib/apnsPayload";
import type { ActivityAggregate, ActivityAlert, SessionState } from "./lib/model";
import {
  apnsDeliveryResultValidator,
  apnsRequestValidator,
  deliveryJobKindValidator,
  sessionPhaseValidator,
  storedSessionStateValidator,
} from "./lib/validators";

export const healthSummary = internalQuery({
  args: { since: v.number() },
  returns: v.object({ recentPermanentFailure: v.boolean() }),
  handler: async (ctx, args) => {
    const failure = await ctx.db
      .query("deliveryJobs")
      .withIndex("by_status_and_updated_at", (query) =>
        query.eq("status", "dead").gt("updatedAt", args.since),
      )
      .first();
    return { recentPermanentFailure: failure !== null };
  },
});
import { apnsPool } from "./workpool";

const MAX_STATE_ROWS = 500;
const MAX_PUBLISHER_EXCLUSIONS = 1_000;
const PUSH_TO_START_LEASE_MS = 15 * 60_000;

function semanticAggregateFingerprint(
  value: ActivityAggregate,
  includeStreamIdentity: boolean,
): string {
  return JSON.stringify({
    schemaVersion: value.schemaVersion,
    activeCount: value.activeCount,
    title: value.title,
    subtitle: value.subtitle,
    rows: [...value.rows]
      .sort((left, right) =>
        `${left.publisherId}\u0000${left.sessionId}${includeStreamIdentity ? `\u0000${left.streamId ?? ""}` : ""}`.localeCompare(
          `${right.publisherId}\u0000${right.sessionId}${includeStreamIdentity ? `\u0000${right.streamId ?? ""}` : ""}`,
        ),
      )
      .map((row) => ({
        publisherId: row.publisherId,
        sessionId: row.sessionId,
        streamId: includeStreamIdentity ? row.streamId : undefined,
        title: row.title,
        phase: row.phase,
        status: row.status,
        deepLink: row.deepLink,
      })),
  });
}

function asSessionState(state: DataModel["sessionStates"]["document"]): SessionState {
  return {
    scopeId: state.scopeId,
    deleted: state.deleted,
    publisherId: state.publisherId,
    publisherLabel: state.publisherLabel,
    sessionId: state.sessionId,
    streamId: state.streamId,
    eventId: state.eventId,
    revision: state.revision,
    title: state.title,
    phase: state.phase,
    activityPhase: state.activityPhase,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    toolCount: state.toolCount,
    activityAt: state.activityAt,
    currentTool: state.currentTool,
    planCompleted: state.planCompleted,
    planTotal: state.planTotal,
    workerCount: state.workerCount,
    deepLink: state.deepLink,
    expiresAt: state.expiresAt,
    terminalExpiresAt: state.terminalExpiresAt,
    activityExpiresAt: state.activityExpiresAt,
    origin: state.origin,
    alertEligible: state.alertEligible,
    approvalHeadId: state.approvalHeadId,
    inputHeadId: state.inputHeadId,
    decisionReviewId: state.decisionReviewId,
    decisionReviewTitle: state.decisionReviewTitle,
    agentNotices: state.agentNotices,
  };
}

async function currentVisibleSessions(ctx: MutationCtx, userId: string, now: number): Promise<SessionState[]> {
  const states = await ctx.db
    .query("sessionStates")
    .withIndex("by_version_and_user_id_and_expires_at", (query) =>
      query.eq("version", 2).eq("userId", userId).gt("expiresAt", now),
    )
    .take(MAX_STATE_ROWS);
  return (await visiblePublisherStates(ctx, userId, states.filter(isCurrentActivityState))).map(asSessionState);
}

async function currentStates(ctx: MutationCtx, userId: string, now: number): Promise<SessionState[]> {
  const [sessions, retained] = await Promise.all([currentVisibleSessions(ctx, userId, now), retainedStates(ctx, userId)]);
  return [...sessions, ...retained];
}

async function visibleToDevice(
  ctx: MutationCtx, device: Doc<"devices">, states: SessionState[], excluded: Set<string>, activity?: Doc<"liveActivities">,
) {
  const allowsScope = await sessionScopes(ctx, device.userId, states);
  return states.filter((state) => !excluded.has(state.publisherId) && allowsScope(state, device.sessionId)
    && (state.scopeId === undefined || !activity || activity.relaySessionId === device.sessionId));
}

async function excludedPublisherIds(
  ctx: MutationCtx,
  userId: string,
  deviceId: string,
): Promise<Set<string>> {
  const exclusions = await ctx.db
    .query("devicePublisherExclusions")
    .withIndex("by_user_id_and_device_id_and_publisher_id", (query) =>
      query.eq("userId", userId).eq("deviceId", deviceId),
    )
    .take(MAX_STATE_ROWS);
  return new Set(exclusions.map((item) => item.publisherId));
}

function pendingJobs(
  ctx: MutationCtx,
  { userId, deviceId, activityId, stateFingerprint }: Pick<Doc<"deliveryJobs">, "userId" | "deviceId" | "activityId" | "stateFingerprint">,
  status: "queued" | "running",
) {
  const jobs = ctx.db.query("deliveryJobs");
  return activityId
    ? jobs.withIndex("by_user_id_and_activity_id_and_state_fingerprint_and_status", (query) =>
      query.eq("userId", userId).eq("activityId", activityId).eq("stateFingerprint", stateFingerprint).eq("status", status))
    : jobs.withIndex("by_user_id_and_device_id_and_state_fingerprint_and_status", (query) =>
      query.eq("userId", userId).eq("deviceId", deviceId).eq("stateFingerprint", stateFingerprint).eq("status", status));
}

type PushableDevice = Doc<"devices"> & Required<Pick<Doc<"devices">, "pushToken" | "bundleId" | "apsEnvironment">>;

// A signed-in device APNs can reach through its push token.
function receivesPushes(device: Doc<"devices">, now: number): device is PushableDevice {
  return device.revokedAt === undefined
    && (device.sessionExpiresAt === undefined || device.sessionExpiresAt > now)
    && !!device.pushToken && !!device.bundleId && !!device.apsEnvironment;
}

function receivesNotifications(device: Doc<"devices">, now: number): device is PushableDevice {
  return receivesPushes(device, now) && device.preferences.notificationsEnabled;
}

// A Time Sensitive alert moves to the standalone notification. A device that cannot receive one keeps it on its activity.
function activityAlertForDevice(alert: ActivityAlert | null, device: Doc<"devices">, now: number): ActivityAlert | null {
  if (!alert?.interruptionLevel || receivesNotifications(device, now)) return alert;
  const { interruptionLevel: _interruptionLevel, ...rest } = alert;
  return rest;
}

function carriesAlert(payload: unknown): boolean {
  return (payload as { aps?: { alert?: unknown } }).aps?.alert !== undefined;
}

async function enqueueJob(
  ctx: MutationCtx,
  input: {
    userId: string;
    deviceId: string;
    activityId?: string;
    sourcePublisherId?: string;
    sourceSessionId?: string;
    sourceApprovalHeadId?: string;
    sourceInputHeadId?: string;
    sourceDecisionReviewId?: string;
    sourceAgentNotifyId?: string;
    sourceServerNoticeId?: string;
    sourcePublisherOwnerUserId?: string;
    sourceProfileId?: string;
    sourceScopeId?: string;
    kind: Infer<typeof deliveryJobKindValidator>;
    request: ApnsRequest;
    aggregate?: ActivityAggregate;
    stateFingerprint: string;
    now: number;
  },
): Promise<void> {
  const alerted = carriesAlert(input.request.payload);
  const silentQueuedIds: Id<"deliveryJobs">[] = [];
  for (const status of ["running", "queued"] as const) {
    for await (const job of pendingJobs(ctx, input, status)) {
      if (!alerted || carriesAlert(JSON.parse(job.request.payloadJson))) return;
      if (status === "queued") silentQueuedIds.push(job._id);
    }
  }
  // Replace queued silent jobs only after confirming no alert is already pending.
  for (const jobId of silentQueuedIds) {
    await ctx.db.patch(jobId, { status: "stale", updatedAt: input.now });
  }

  const jobId = await ctx.db.insert("deliveryJobs", {
    userId: input.userId,
    deviceId: input.deviceId,
    activityId: input.activityId,
    sourcePublisherId: input.sourcePublisherId,
    sourceSessionId: input.sourceSessionId,
    sourceApprovalHeadId: input.sourceApprovalHeadId,
    sourceInputHeadId: input.sourceInputHeadId,
    sourceDecisionReviewId: input.sourceDecisionReviewId,
    sourceAgentNotifyId: input.sourceAgentNotifyId,
    sourceServerNoticeId: input.sourceServerNoticeId,
    sourcePublisherOwnerUserId: input.sourcePublisherOwnerUserId,
    sourceProfileId: input.sourceProfileId,
    sourceScopeId: input.sourceScopeId,
    kind: input.kind,
    expectedToken: input.request.token,
    stateFingerprint: input.stateFingerprint,
    request: {
      token: input.request.token,
      topic: input.request.topic,
      environment: input.request.environment,
      pushType: input.request.pushType,
      priority: input.request.priority,
      payloadJson: JSON.stringify(input.request.payload),
      collapseId: input.request.collapseId,
    },
    aggregate: input.aggregate,
    status: "queued",
    attemptCount: 0,
    createdAt: input.now,
    updatedAt: input.now,
  });
  await apnsPool.enqueueAction(ctx, internal.apns.sendJob, { jobId }, {
    onComplete: internal.delivery.completeJob,
    context: { jobId },
  });
}

export async function enqueueTestNotification(
  ctx: MutationCtx,
  device: Pick<PushableDevice, "_id" | "userId" | "deviceId" | "pushToken" | "bundleId" | "apsEnvironment">,
  now: number,
): Promise<void> {
  await enqueueJob(ctx, {
    userId: device.userId,
    deviceId: device.deviceId,
    kind: "notification",
    request: makeNotification({
      token: device.pushToken,
      bundleId: device.bundleId,
      environment: device.apsEnvironment,
      alert: { title: "Talaria test notification", body: "Relay alerts reach this device." },
      threadId: "relay-test-notification",
      collapseId: `relay-test:${now}`,
    }),
    stateFingerprint: `notification:test:${device._id}:${now}`,
    now,
  });
}

function latestBadgeJob(ctx: MutationCtx, userId: string, deviceId: string) {
  return ctx.db.query("deliveryJobs")
    .withIndex("by_user_id_and_device_id_and_kind", (query) =>
      query.eq("userId", userId).eq("deviceId", deviceId).eq("kind", "badge"))
    .order("desc")
    .first();
}

async function enqueueBadgeIfChanged(ctx: MutationCtx, device: PushableDevice, badge: number, now: number) {
  const latest = await latestBadgeJob(ctx, device.userId, device.deviceId);
  if (latest === null && badge === 0) return;
  if (latest?.expectedToken === device.pushToken && latest.status !== "dead" && latest.status !== "stale"
    && (JSON.parse(latest.request.payloadJson) as { aps: { badge: number } }).aps.badge === badge) return;

  await enqueueJob(ctx, {
    userId: device.userId,
    deviceId: device.deviceId,
    kind: "badge",
    request: makeBadgePush({ token: device.pushToken, bundleId: device.bundleId, environment: device.apsEnvironment, badge }),
    // A count can recur while one of its previous jobs is still queued.
    stateFingerprint: `badge:${latest?._id ?? "initial"}`,
    now,
  });
}

export async function enqueueDisplacedActivityEnd(
  ctx: MutationCtx,
  activity: Doc<"liveActivities">,
  device: Doc<"devices">,
  now: number,
): Promise<void> {
  if (!device.bundleId || !device.apsEnvironment) return;
  await enqueueJob(ctx, {
    userId: activity.userId,
    deviceId: activity.deviceId,
    activityId: activity.activityId,
    kind: "live_activity_end",
    request: makeLiveActivityEnd({
      token: activity.activityPushToken,
      bundleId: device.bundleId,
      environment: device.apsEnvironment,
      aggregate: null,
      nowEpochSeconds: Math.floor(now / 1_000),
      dismissalDelaySeconds: 0,
    }),
    stateFingerprint: `end:displaced:${activity.deviceId}:${activity.activityId}`,
    now,
  });
}

// TAL-232: one silent push per enrolled device of each user the profile grant reaches, once per event and device. A
// replayed or retried event finds the job it already queued, whatever its status, and queues nothing. Grants are read
// here, not when the event arrived, so an enrollment that moved in between receives nothing.
export const enqueueSessionStarted = internalMutation({
  args: { publisherOwnerUserId: v.string(), publisherId: v.string(), profileId: v.string(), sessionId: v.string(), eventId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    const grants = await grantsForProfile(ctx, args.publisherOwnerUserId, args.publisherId, args.profileId);
    for (const grant of grants) {
      const { userId } = grant;
      const devices = await ctx.db
        .query("devices")
        .withIndex("by_user_id_and_updated_at", (query) => query.eq("userId", userId))
        .order("desc")
        .take(100);
      for (const device of devices) {
        if (!receivesPushes(device, now) || !grantAllowsSession(grant, device.sessionId)
          || (await excludedPublisherIds(ctx, userId, device.deviceId)).has(args.publisherId)) continue;
        const stateFingerprint = `background:started:${JSON.stringify([args.publisherId, args.profileId, args.eventId])}:${device.deviceId}`;
        const existing = await ctx.db
          .query("deliveryJobs")
          .withIndex("by_user_id_and_device_id_and_state_fingerprint_and_status", (query) =>
            query.eq("userId", userId).eq("deviceId", device.deviceId).eq("stateFingerprint", stateFingerprint),
          )
          .first();
        if (existing) continue;
        await enqueueJob(ctx, {
          userId,
          deviceId: device.deviceId,
          kind: "background",
          sourcePublisherId: args.publisherId,
          sourceSessionId: args.sessionId,
          sourcePublisherOwnerUserId: args.publisherOwnerUserId,
          sourceProfileId: args.profileId,
          sourceScopeId: grant.scopeId,
          request: makeSessionStartedPush({
            token: device.pushToken,
            bundleId: device.bundleId,
            environment: device.apsEnvironment,
            publisherId: args.publisherId,
            sessionId: args.sessionId,
          }),
          stateFingerprint,
          now,
        });
      }
    }
    return null;
  },
});

// TAL-2665: one alert per server notice (an update is available) to each signed-in device of the publisher's owner that
// opted in, once per notice and device whichever enrolled profile carried it. Other users the profile is shared with
// receive nothing. Grouped apart from every chat's alerts.
export const enqueueServerNotice = internalMutation({
  args: {
    publisherOwnerUserId: v.string(), publisherId: v.string(), profileId: v.string(),
    noticeId: v.string(), title: v.string(), body: v.string(), deepLink: v.string(),
    receivedAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    const grants = await grantsForProfile(ctx, args.publisherOwnerUserId, args.publisherId, args.profileId);
    const grant = grants.find((entry) => entry.userId === args.publisherOwnerUserId);
    if (!grant) return null;
    const userId = args.publisherOwnerUserId;
    const target = args.noticeId.startsWith("update_available:webui:") ? "webui"
      : args.noticeId.startsWith("update_available:agent:") ? "agent" : null;
    const receivedAt = args.receivedAt ?? now;
    const devices = await ctx.db
      .query("devices")
      .withIndex("by_user_id_and_updated_at", (query) => query.eq("userId", userId))
      .order("desc")
      .take(100);
    for (const device of devices) {
      if (!receivesNotifications(device, now) || !grantAllowsSession(grant, device.sessionId) || !serverNoticeAllowed(device.preferences, true)) continue;
      if ((await excludedPublisherIds(ctx, userId, device.deviceId)).has(args.publisherId)) continue;
      const receipt = target === null ? null : await ctx.db.query("serverNoticeReceipts")
        .withIndex("by_user_id_and_publisher_id_and_device_id_and_target", (query) =>
          query.eq("userId", userId).eq("publisherId", args.publisherId).eq("deviceId", device.deviceId).eq("target", target),
        ).unique();
      if (receipt && (receipt.noticeId === args.noticeId || receipt.receivedAt > receivedAt)) continue;
      const stateFingerprint = `notification:server:${JSON.stringify([args.publisherId, args.noticeId])}:${device.deviceId}`;
      const existing = await ctx.db
        .query("deliveryJobs")
        .withIndex("by_user_id_and_device_id_and_state_fingerprint_and_status", (query) =>
          query.eq("userId", userId).eq("deviceId", device.deviceId).eq("stateFingerprint", stateFingerprint),
        )
        .first();
      if (existing) continue;
      await enqueueJob(ctx, {
        userId,
        deviceId: device.deviceId,
        kind: "notification",
        sourcePublisherId: args.publisherId,
        sourceScopeId: grant.scopeId,
        sourceServerNoticeId: args.noticeId,
        request: makeNotification({
          token: device.pushToken,
          bundleId: device.bundleId,
          environment: device.apsEnvironment,
          alert: { title: args.title, body: args.body, interruptionLevel: "active", deepLink: args.deepLink },
          row: { publisherId: args.publisherId, deepLink: args.deepLink },
          threadId: await sha256(JSON.stringify(["server", args.publisherId])),
          collapseId: await sha256(JSON.stringify(["server", args.publisherId, args.noticeId])),
        }),
        stateFingerprint,
        now,
      });
      if (receipt) await ctx.db.patch(receipt._id, { noticeId: args.noticeId, receivedAt });
      else if (target) await ctx.db.insert("serverNoticeReceipts", {
        userId, publisherId: args.publisherId, deviceId: device.deviceId, target, noticeId: args.noticeId, receivedAt,
      });
    }
    return null;
  },
});

export const recompute = internalMutation({
  args: {
    userId: v.string(),
    publisherId: v.optional(v.string()),
    sessionId: v.optional(v.string()),
    previousPhase: v.optional(sessionPhaseValidator),
    transitions: v.optional(v.array(v.object({
      publisherId: v.string(),
      sessionId: v.string(),
      previousPhase: v.optional(sessionPhaseValidator),
      previousApprovalHeadId: v.optional(v.string()),
      previousInputHeadId: v.optional(v.string()),
      previousDecisionReviewId: v.optional(v.string()),
      previousAgentNotifyIds: v.optional(v.array(v.string())),
      state: v.optional(storedSessionStateValidator),
    }))),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    const [states, activities, devices, exclusions] = await Promise.all([
      currentStates(ctx, args.userId, now),
      ctx.db
        .query("liveActivities")
        .withIndex("by_user_id_and_mode_and_ended_at", (query) =>
          query.eq("userId", args.userId).eq("mode", "all_running").eq("endedAt", undefined),
        )
        .take(100),
      ctx.db
        .query("devices")
        .withIndex("by_user_id_and_updated_at", (query) => query.eq("userId", args.userId))
        .order("desc")
        .take(100),
      ctx.db
        .query("devicePublisherExclusions")
        .withIndex("by_user_id_and_device_id_and_publisher_id", (query) =>
          query.eq("userId", args.userId),
        )
        .take(MAX_PUBLISHER_EXCLUSIONS),
    ]);
    const perSessionActivities = await ctx.db
      .query("liveActivities")
      .withIndex("by_user_id_and_mode_and_ended_at", (query) =>
        query.eq("userId", args.userId).eq("mode", "per_session").eq("endedAt", undefined),
      )
      .take(100);
    const allActivities = [...activities, ...perSessionActivities];
    const devicesById = new Map(devices.map((device) => [device.deviceId, device]));
    const exclusionsByDevice = new Map<string, Set<string>>();
    if (exclusions.length === MAX_PUBLISHER_EXCLUSIONS) {
      // ponytail: fail closed above 1,000 exclusions; paginate per-device recompute if real accounts hit this.
      const everyPublisher = new Set(states.map((state) => state.publisherId));
      for (const device of devices) exclusionsByDevice.set(device.deviceId, everyPublisher);
    } else {
      for (const exclusion of exclusions) {
        const deviceExclusions = exclusionsByDevice.get(exclusion.deviceId) ?? new Set<string>();
        deviceExclusions.add(exclusion.publisherId);
        exclusionsByDevice.set(exclusion.deviceId, deviceExclusions);
      }
    }
    const transitions = args.transitions ?? (
      args.publisherId && args.sessionId && args.previousPhase
        ? [{
            publisherId: args.publisherId,
            sessionId: args.sessionId,
            previousPhase: args.previousPhase,
          }]
        : []
    );
    const visibleTransitionStates = new Set(await visiblePublisherStates(
      ctx, args.userId, transitions.flatMap((transition) => transition.state ? [transition.state] : []),
    ));
    const changed = transitions.flatMap((transition) => {
      if (transition.state && !visibleTransitionStates.has(transition.state)) return [];
      const state = transition.state ?? states.find(
        (candidate) =>
          candidate.publisherId === transition.publisherId &&
          candidate.sessionId === transition.sessionId,
      );
      return state ? [{ ...transition, state }] : [];
    });
    const allowsScope = await sessionScopes(ctx, args.userId, [...states, ...changed.map(({ state }) => state)]);
    const allowsState = (device: Doc<"devices">, state: SessionState) =>
      !exclusionsByDevice.get(device.deviceId)?.has(state.publisherId) && allowsScope(state, device.sessionId);
    const statesForDevice = (device: Doc<"devices">) => states.filter((state) => allowsState(device, state));
    // The alerts a device's preferences and publisher subscriptions allow for this run's transitions.
    const alertsFor = (device: Doc<"devices">) => changed.flatMap(({ state, previousPhase, previousApprovalHeadId, previousDecisionReviewId, previousInputHeadId }) => {
      if (!allowsState(device, state)) return [];
      const alert = alertForTransition(previousPhase ?? null, state, device.preferences, previousApprovalHeadId, previousDecisionReviewId, previousInputHeadId);
      return alert ? [{ alert, state }] : [];
    });
    // TAL-1970: agent notices a device's publisher subscriptions allow; each is its own notification, never a Live
    // Activity alert, so it neither replaces nor is replaced by the transition's phase alert.
    const noticesFor = (device: Doc<"devices">) => changed.flatMap(({ state, previousAgentNotifyIds }) =>
      !allowsState(device, state)
        ? []
        : agentNotifyAlerts(state, previousAgentNotifyIds).map((alert) => ({ alert, state })));
    const changedState = changed[0]?.state ?? null;
    const alertedDevices = new Set<string>();

    const activeAggregateDevices = new Set(activities.map((activity) => activity.deviceId));
    for (const device of devices) {
      const deviceStates = statesForDevice(device);
      const aggregate = makeAggregate(deviceStates, now, true);
      if (aggregate === null || aggregate.activeCount === 0) {
        if (device.pushToStartDeferredAt !== undefined) {
          await ctx.db.patch(device._id, { pushToStartDeferredAt: undefined, updatedAt: now });
        }
        continue;
      }
      if (activeAggregateDevices.has(device.deviceId)) {
        if (device.pushToStartDeferredAt !== undefined) {
          await ctx.db.patch(device._id, { pushToStartDeferredAt: undefined, updatedAt: now });
        }
        continue;
      }
      // APNs requires an alert on push-to-start. An ineligible event on a device without an aggregate activity defers
      // the start instead of injecting the fallback alert. The deferral is tracked before the validity and lease
      // checks so a disabled device or a stale in-flight start cannot leak or strand it. It holds while the suppressed
      // state is still visible, and otherwise until an eligible phase transition, an activity, or idle work releases
      // it, so heartbeats, retention, and idle recomputes cannot alert for the suppressed event.
      const visibleChanges = changed.filter(({ state }) => allowsState(device, state));
      const ineligibleChange = visibleChanges.some(({ state }) => state.alertEligible === false);
      const eligibleTransition = visibleChanges.some(({ state, previousPhase, previousApprovalHeadId, previousDecisionReviewId, previousInputHeadId }) =>
        (previousPhase === undefined || isAttentionTransition(previousPhase, previousApprovalHeadId, state, previousInputHeadId)
          || (!!state.decisionReviewId && state.decisionReviewId !== previousDecisionReviewId))
          && state.alertEligible !== false,
      );
      const ineligibleRow = deviceStates.some((state) => state.alertEligible === false && !isTerminalPhase(activityPhase(state)));
      const deferred = ineligibleChange || ineligibleRow
        || (device.pushToStartDeferredAt !== undefined && !eligibleTransition);
      if ((ineligibleChange || ineligibleRow) && device.pushToStartDeferredAt === undefined) {
        await ctx.db.patch(device._id, { pushToStartDeferredAt: now, updatedAt: now });
      } else if (!deferred && device.pushToStartDeferredAt !== undefined) {
        await ctx.db.patch(device._id, { pushToStartDeferredAt: undefined, updatedAt: now });
      }
      if (
        device.revokedAt !== undefined ||
        (device.sessionExpiresAt !== undefined && device.sessionExpiresAt <= now) ||
        !device.bundleId ||
        !device.apsEnvironment ||
        !device.preferences.liveActivitiesEnabled ||
        !device.pushToStartToken
      ) {
        continue;
      }
      if ((device.pushToStartIssuedAt ?? 0) > now - PUSH_TO_START_LEASE_MS) continue;
      const transition = alertsFor(device)[0];
      const startAlert = activityAlertForDevice(transition?.alert ?? null, device, now);
      if (!transition && deferred) continue;
      const request = makeLiveActivityStart({
        token: device.pushToStartToken,
        bundleId: device.bundleId,
        environment: device.apsEnvironment,
        aggregate,
        nowEpochSeconds: Math.floor(now / 1_000),
        alert: startAlert,
      });
      await enqueueJob(ctx, {
        userId: args.userId,
        deviceId: device.deviceId,
        kind: "live_activity_start",
        sourcePublisherId: transition?.state.scopeId ? transition.state.publisherId : undefined,
        sourceSessionId: transition?.state.scopeId ? transition.state.sessionId : undefined,
        sourceScopeId: transition?.state.scopeId,
        request,
        aggregate,
        stateFingerprint: `start:${device.pushToStartToken}:${aggregateFingerprint(aggregate)}`,
        now,
      });
      await ctx.db.patch(device._id, { pushToStartIssuedAt: now, pushToStartDeferredAt: undefined, updatedAt: now });
      if (liveActivityAlert(startAlert)) alertedDevices.add(device.deviceId);
    }

    for (const activity of allActivities) {
      const device = devicesById.get(activity.deviceId);
      if (
        !device ||
        device.revokedAt !== undefined ||
        (device.sessionExpiresAt !== undefined && device.sessionExpiresAt <= now) ||
        !device.bundleId ||
        !device.apsEnvironment ||
        !device.preferences.liveActivitiesEnabled
      ) {
        continue;
      }
      const allowsActivityState = (state: SessionState) =>
        allowsState(device, state) && (state.scopeId === undefined || activity.relaySessionId === device.sessionId);
      const deviceStates = states.filter(allowsActivityState);
      const activityStates = activity.mode === "all_running"
        ? deviceStates
        : deviceStates.filter(
            (state) =>
              state.publisherId === activity.publisherId && state.sessionId === activity.sessionId
                && (activity.streamId === undefined || state.streamId === activity.streamId),
          );
      const nextAggregate = makeAggregate(activityStates, now, true);
      const activityChanged = changed.filter(
        ({ state }) => allowsActivityState(state),
      );
      const alerted = alertsFor(device).find(({ state }) => allowsActivityState(state) &&
        (activity.mode === "all_running"
          || (activity.publisherId === state.publisherId && activity.sessionId === state.sessionId)),
      );
      const alert = activityAlertForDevice(alerted?.alert ?? null, device, now);
      // Source the job from the alerting state so claiming can revalidate that alert's eligibility.
      const activityChangedState = alerted?.state ?? activityChanged[0]?.state ?? null;

      const seededLeaseUntil = activity.emptyStateLeaseUntil;
      const seededLeaseActive = seededLeaseUntil !== undefined && seededLeaseUntil > now;
      const hasCompleteStreamIdentity = activity.lastAggregate?.rows.every(
        (row) => row.streamId !== undefined,
      ) ?? false;
      const matchesDeliveredAggregate =
        nextAggregate !== null &&
        activity.lastAggregate !== undefined &&
        semanticAggregateFingerprint(
          activity.lastAggregate,
          hasCompleteStreamIdentity,
        ) ===
          semanticAggregateFingerprint(nextAggregate, hasCompleteStreamIdentity);
      if (
        seededLeaseUntil !== undefined &&
        seededLeaseUntil > now &&
        (nextAggregate === null || matchesDeliveredAggregate)
      ) {
        await ctx.scheduler.runAfter(
          seededLeaseUntil - now,
          internal.delivery.recompute,
          { userId: args.userId },
        );
        continue;
      }
      if (nextAggregate === null) {
        const terminalAggregate = makeAggregate(activityStates, now, true);
        const request = makeLiveActivityEnd({
          token: activity.activityPushToken,
          bundleId: device.bundleId,
          environment: device.apsEnvironment,
          aggregate: terminalAggregate,
          nowEpochSeconds: Math.floor(now / 1_000),
          dismissalDelaySeconds: 15,
          alert,
        });
        await enqueueJob(ctx, {
          userId: args.userId,
          deviceId: activity.deviceId,
          activityId: activity.activityId,
          kind: "live_activity_end",
          sourcePublisherId: activityChangedState?.publisherId,
          sourceSessionId: activityChangedState?.sessionId,
          sourceScopeId: activityChangedState?.scopeId,
          request: activity.attributesType === "AgentRunActivityAttributes" ? nativeSessionRequest(request) : request,
          aggregate: terminalAggregate ?? activity.lastAggregate,
          stateFingerprint: `end:${aggregateFingerprint(terminalAggregate)}`,
          now,
        });
        if (liveActivityAlert(alert)) alertedDevices.add(activity.deviceId);
        continue;
      }
      if (
        !seededLeaseActive &&
        !shouldUpdateAggregate(
          activity.lastAggregate ?? null,
          nextAggregate,
          activity.lastDeliveryAt ?? null,
          now,
        )
      ) {
        if (
          activity.lastAggregate &&
          activity.lastDeliveryAt !== undefined &&
          aggregateFingerprint(activity.lastAggregate) !== aggregateFingerprint(nextAggregate)
        ) {
          await ctx.scheduler.runAfter(
            Math.max(0, activity.lastDeliveryAt + 15_000 - now),
            internal.delivery.recompute,
            // The transition alerts in this run; replaying it would re-send that alert.
            { userId: args.userId },
          );
        }
        continue;
      }
      const request = makeLiveActivityUpdate({
        token: activity.activityPushToken,
        bundleId: device.bundleId,
        environment: device.apsEnvironment,
        aggregate: nextAggregate,
        nowEpochSeconds: Math.floor(now / 1_000),
        alert,
      });
      await enqueueJob(ctx, {
        userId: args.userId,
        deviceId: activity.deviceId,
        activityId: activity.activityId,
        kind: "live_activity_update",
        sourcePublisherId: activityChangedState?.publisherId,
        sourceSessionId: activityChangedState?.sessionId,
        sourceScopeId: activityChangedState?.scopeId,
        request: activity.attributesType === "AgentRunActivityAttributes" ? nativeSessionRequest(request) : request,
        aggregate: nextAggregate,
        stateFingerprint: aggregateFingerprint(nextAggregate),
        now,
      });
      if (liveActivityAlert(alert)) alertedDevices.add(activity.deviceId);
    }

    if (changedState) {
      for (const device of devices) {
          if (!receivesNotifications(device, now)) continue;
          for (const { alert, state: noticeState } of noticesFor(device)) {
            await enqueueJob(ctx, {
              userId: args.userId,
              deviceId: device.deviceId,
              kind: "notification",
              sourcePublisherId: noticeState.publisherId,
              sourceSessionId: noticeState.sessionId,
              sourceScopeId: noticeState.scopeId,
              sourceAgentNotifyId: alert.agentNotifyId,
              request: makeNotification({
                token: device.pushToken,
                bundleId: device.bundleId,
                environment: device.apsEnvironment,
                alert,
                row: rowForState(noticeState),
                threadId: await sha256(JSON.stringify(["alert", noticeState.publisherId, noticeState.sessionId])),
                // Grouped with the chat, but never collapsed into its phase alerts or another notice.
                collapseId: await sha256(JSON.stringify(["agent", noticeState.publisherId, noticeState.sessionId, alert.agentNotifyId])),
              }),
              stateFingerprint: `notification:agent:${JSON.stringify([noticeState.publisherId, noticeState.sessionId, alert.agentNotifyId])}:${device.deviceId}`,
              now,
            });
          }
          const alerts = alertsFor(device);
          // Approvals, questions, and decision reviews use standalone notifications. Keep the single passive fallback.
          const standaloneAlerts = alerts.filter(({ alert }) => alert.interruptionLevel);
          const notificationAlerts = standaloneAlerts.length > 0 || alertedDevices.has(device.deviceId)
            ? standaloneAlerts
            : alerts.slice(0, 1);
          for (const { alert, state: notificationState } of notificationAlerts) {
            // A prompt alert is keyed by its queue head rather than the snapshot that revealed it, so a later
            // snapshot of the same head neither drops a retrying delivery nor queues a second alert.
            // TAL-1966: a decision review alert is keyed by its review, so it is queued once whichever snapshot carried it.
            const decisionReviewId = alert.deepLink !== undefined ? notificationState.decisionReviewId : undefined;
            const approvalHeadId = decisionReviewId === undefined && activityPhase(notificationState) === "waiting_for_approval"
              ? notificationState.approvalHeadId
              : undefined;
            const inputHeadId = alert.category === "talaria.input" ? alert.headId : undefined;
            const sessionKey = [notificationState.publisherId, notificationState.sessionId];
            const promptKey = inputHeadId !== undefined ? `input:${JSON.stringify([...sessionKey, inputHeadId])}`
              : approvalHeadId !== undefined ? `approval:${JSON.stringify([...sessionKey, approvalHeadId])}`
              : undefined;
            await enqueueJob(ctx, {
              userId: args.userId,
              deviceId: device.deviceId,
              kind: "notification",
              sourcePublisherId: notificationState.publisherId,
              sourceSessionId: notificationState.sessionId,
              sourceScopeId: notificationState.scopeId,
              sourceApprovalHeadId: approvalHeadId,
              sourceInputHeadId: inputHeadId,
              sourceDecisionReviewId: decisionReviewId,
              request: makeNotification({
                token: device.pushToken,
                bundleId: device.bundleId,
                environment: device.apsEnvironment,
                alert,
                row: rowForState(notificationState),
                // The relay keys a chat by publisher and session (one sessionStates row each); base64url SHA-256 fits APNs' 64-byte limit.
                threadId: await sha256(JSON.stringify(["alert", ...sessionKey])),
                ...(inputHeadId !== undefined ? { collapseId: await sha256(JSON.stringify(["input", ...sessionKey, inputHeadId])) } : {}),
              }),
              stateFingerprint: decisionReviewId !== undefined
                ? `notification:decision:${JSON.stringify([notificationState.publisherId, notificationState.sessionId, notificationState.decisionReviewId])}:${device.deviceId}`
                : `notification:${promptKey ?? notificationState.eventId}:${device.deviceId}`,
              now,
            });
          }
      }
    }
    for (const device of devices) {
      if (!receivesNotifications(device, now)) continue;
      const visible = statesForDevice(device);
      await enqueueBadgeIfChanged(ctx, device, countWaitingSessions(visible, now), now);
    }
    return null;
  },
});

function notificationEventMatches(job: Doc<"deliveryJobs">, state: Doc<"sessionStates">): boolean {
  if (job.sourceApprovalHeadId !== undefined) {
    return activityPhase(state) === "waiting_for_approval" && state.approvalHeadId === job.sourceApprovalHeadId;
  }
  if (job.sourceInputHeadId !== undefined) {
    return activityPhase(state) === "waiting_for_input" && state.inputHeadId === job.sourceInputHeadId;
  }
  return job.stateFingerprint.includes(`:${state.eventId}:`);
}

export const claimJob = internalMutation({
  args: { jobId: v.id("deliveryJobs"), now: v.number() },
  returns: v.union(
    v.object({ status: v.literal("stale") }),
    v.object({
      status: v.literal("ready"),
      kind: deliveryJobKindValidator,
      request: apnsRequestValidator,
    }),
  ),
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (!job?.userId || (job.status !== "queued" && job.status !== "running")) {
      return { status: "stale" as const };
    }
    let request = job.request;
    const activityId = job.activityId;
    const [device, activity] = await Promise.all([
      ctx.db
        .query("devices")
        .withIndex("by_user_id_and_device_id", (query) =>
          query.eq("userId", job.userId).eq("deviceId", job.deviceId),
        )
        .unique(),
      activityId ? ctx.db
        .query("liveActivities")
        .withIndex("by_user_id_and_device_id_and_activity_id", (query) =>
          query.eq("userId", job.userId).eq("deviceId", job.deviceId).eq("activityId", activityId),
        )
        .unique() : null,
    ]);
    if (activityId) {
      const isDisplacementEnd = job.kind === "live_activity_end"
        && job.stateFingerprint === `end:displaced:${job.deviceId}:${activityId}`;
      if (
        !activity ||
        (isDisplacementEnd ? activity.endedAt === undefined : activity.endedAt !== undefined) ||
        activity.activityPushToken !== job.expectedToken ||
        !device ||
        device.revokedAt !== undefined ||
        (device.sessionExpiresAt !== undefined && device.sessionExpiresAt <= args.now) ||
        (job.kind === "live_activity_update" && !device.preferences.liveActivitiesEnabled)
      ) {
        await ctx.db.patch(job._id, { status: "stale", updatedAt: args.now });
        return { status: "stale" as const };
      }
      const states = await currentStates(ctx, job.userId, args.now);
      const excluded = await excludedPublisherIds(ctx, job.userId, job.deviceId);
      const deviceStates = await visibleToDevice(ctx, device, states, excluded, activity);
      const activityStates = activity.mode === "all_running"
        ? deviceStates
        : deviceStates.filter(
            (state) =>
              state.publisherId === activity.publisherId && state.sessionId === activity.sessionId
                && (activity.streamId === undefined || state.streamId === activity.streamId),
          );
      const currentAggregate = makeAggregate(activityStates, args.now, true);
      const stateIsCurrent =
        isDisplacementEnd
          ? true
          : job.kind === "live_activity_end"
          ? currentAggregate === null &&
            job.stateFingerprint === `end:${aggregateFingerprint(makeAggregate(activityStates, args.now, true))}`
          : aggregateFingerprint(currentAggregate) === job.stateFingerprint;
      if (!stateIsCurrent) {
        await ctx.db.patch(job._id, { status: "stale", updatedAt: args.now });
        return { status: "stale" as const };
      }
      const payload = JSON.parse(job.request.payloadJson) as { aps: Record<string, unknown> };
      if (payload.aps.alert !== undefined) {
        // Deliver current state silently when its alert policy changed after enqueue.
        const source = job.sourcePublisherId && job.sourceSessionId ? await scopedState(ctx, job.userId, {
          publisherId: job.sourcePublisherId, scopeId: job.sourceScopeId, sessionId: job.sourceSessionId,
        }) : null;
        const visibleSource = source && !source.deleted ? await visiblePublisherStates(ctx, job.userId, [source]) : [];
        const legacyGrant = !source && job.sourceScopeId === undefined && job.sourcePublisherId
          ? await grantForScope(ctx, job.userId, { publisherId: job.sourcePublisherId }) : null;
        const sourceVisible = source
          ? visibleSource.length > 0 && (source.scopeId === undefined || (await visibleToDevice(ctx, device, visibleSource, excluded, activity)).length > 0)
          : job.sourceScopeId === undefined && legacyGrant?.retiredAt === undefined;
        if (!device.preferences.liveActivitiesEnabled || !sourceVisible
          || (source && !alertForState(source, device.preferences))) {
          const { alert: _alert, sound: _sound, ...aps } = payload.aps;
          request = { ...job.request, payloadJson: JSON.stringify({ ...payload, aps }) };
        }
      }
    } else {
      const expectedDeviceToken = job.kind === "live_activity_start"
        ? device?.pushToStartToken
        : device?.pushToken;
      const liveActivitiesDisabled = job.kind === "live_activity_start"
        && device?.preferences.liveActivitiesEnabled !== true;
      if (
        !device ||
        device.revokedAt !== undefined ||
        (device.sessionExpiresAt !== undefined && device.sessionExpiresAt <= args.now) ||
        expectedDeviceToken !== job.expectedToken ||
        liveActivitiesDisabled ||
        ((job.kind === "notification" || job.kind === "badge") && !device.preferences.notificationsEnabled)
      ) {
        await ctx.db.patch(job._id, { status: "stale", updatedAt: args.now });
        if (job.kind === "live_activity_start" && device?.pushToStartToken === job.expectedToken) {
          await ctx.db.patch(device._id, { pushToStartIssuedAt: undefined, updatedAt: args.now });
        }
        return { status: "stale" as const };
      }
      const excluded = await excludedPublisherIds(ctx, job.userId, job.deviceId);
      if (job.kind === "live_activity_start") {
        const [states, activeActivity] = await Promise.all([
          currentStates(ctx, job.userId, args.now),
          ctx.db
            .query("liveActivities")
            .withIndex("by_user_id_and_device_id_and_mode_and_ended_at", (query) =>
              query
                .eq("userId", job.userId)
                .eq("deviceId", job.deviceId)
                .eq("mode", "all_running")
                .eq("endedAt", undefined),
            )
            .first(),
        ]);
        const deviceStates = await visibleToDevice(ctx, device, states, excluded);
        const fingerprint = `start:${job.expectedToken}:${aggregateFingerprint(makeAggregate(deviceStates, args.now, true))}`;
        const sourceGrant = job.sourcePublisherId ? await grantForScope(ctx, job.userId, {
          publisherId: job.sourcePublisherId, scopeId: job.sourceScopeId,
        }) : null;
        const sourceHidden = job.sourcePublisherId &&
          (excluded.has(job.sourcePublisherId) || !sourceGrant || !grantAllowsSession(sourceGrant, device.sessionId));
        // A deferral recorded after this start was queued means its fallback alert is no longer wanted.
        if (activeActivity || sourceHidden || fingerprint !== job.stateFingerprint || device.pushToStartDeferredAt !== undefined) {
          await ctx.db.patch(job._id, { status: "stale", updatedAt: args.now });
          if (device.pushToStartToken === job.expectedToken) {
            await ctx.db.patch(device._id, { pushToStartIssuedAt: undefined, updatedAt: args.now });
            await ctx.scheduler.runAfter(0, internal.delivery.recompute, { userId: job.userId });
          }
          return { status: "stale" as const };
        }
      }
      if (job.sourcePublisherId && job.sourceSessionId && job.kind !== "live_activity_start") {
        if (excluded.has(job.sourcePublisherId)) {
          await ctx.db.patch(job._id, { status: "stale", updatedAt: args.now });
          return { status: "stale" as const };
        }
        const scope = { publisherId: job.sourcePublisherId, scopeId: job.sourceScopeId };
        const [grant, state] = await Promise.all([
          grantForScope(ctx, job.userId, scope),
          scopedState(ctx, job.userId, { ...scope, sessionId: job.sourceSessionId }),
        ]);
        const publisher = grant ? await publisherForGrant(ctx, grant) : null;
        if (
          !grant || !grantAllowsSession(grant, device.sessionId) ||
          !isPublisherStateVisible(publisher, job.createdAt) ||
          // TAL-232: a session-started push needs only the enrollment it came from; the session may not have published
          // state yet.
          (job.kind === "background"
            ? grant.publisherOwnerUserId !== job.sourcePublisherOwnerUserId || grant.profileId !== job.sourceProfileId
            : (
              !state ||
              state.deleted ||
              !isPublisherStateVisible(publisher, state.receivedAt) ||
              // TAL-1970: a queued agent notice stays deliverable while its session state exists; the publisher decided muting.
              (job.sourceAgentNotifyId === undefined && (
                state.alertEligible === false ||
                (job.sourceDecisionReviewId !== undefined
                  ? state.decisionReviewId !== job.sourceDecisionReviewId || !device.preferences.notifyOnInput
                  : (job.kind === "notification" && !alertForState(state, device.preferences)) ||
                    !notificationEventMatches(job, state))))))
        ) {
          await ctx.db.patch(job._id, { status: "stale", updatedAt: args.now });
          return { status: "stale" as const };
        }
      }
      // TAL-2665: a server notice reaches the device only while it opts in and its user still owns the publisher.
      if (job.sourcePublisherId && job.sourceServerNoticeId !== undefined) {
        const grant = await grantForScope(ctx, job.userId, { publisherId: job.sourcePublisherId, scopeId: job.sourceScopeId });
        const publisher = grant ? await publisherForGrant(ctx, grant) : null;
        if (
          !grant || !grantAllowsSession(grant, device.sessionId) ||
          excluded.has(job.sourcePublisherId) ||
          !isPublisherStateVisible(publisher, job.createdAt) ||
          !serverNoticeAllowed(device.preferences, grant.publisherOwnerUserId === job.userId)
        ) {
          await ctx.db.patch(job._id, { status: "stale", updatedAt: args.now });
          return { status: "stale" as const };
        }
      }
      if ((job.kind === "notification" || job.kind === "badge") && receivesNotifications(device, args.now)) {
        if (job.kind === "badge" && (await latestBadgeJob(ctx, job.userId, job.deviceId))?._id !== job._id) {
          await ctx.db.patch(job._id, { status: "stale", updatedAt: args.now });
          return { status: "stale" as const };
        }
        // Re-read the device's total before each attempt. A queued alert or retry might outlive the snapshot it came from.
        const states = await currentVisibleSessions(ctx, job.userId, args.now);
        const visible = excluded.size === MAX_STATE_ROWS ? [] : await visibleToDevice(ctx, device, states, excluded);
        const badge = countWaitingSessions(visible, args.now);
        const payload = JSON.parse(request.payloadJson) as Record<string, unknown>;
        request = { ...request, payloadJson: JSON.stringify(withBadge(payload, badge)) };
        if (job.kind === "notification") await enqueueBadgeIfChanged(ctx, device, badge, args.now);
      }
    }
    await ctx.db.patch(job._id, {
      status: "running",
      ...(request !== job.request ? { request } : {}),
      attemptCount: job.attemptCount + 1,
      updatedAt: args.now,
    });
    if (device.preferences.notificationSoundEnabled === false) {
      // Keep the queued sound intact so a retry can use the latest preference.
      request = { ...request, payloadJson: omitApnsSound(request.payloadJson, request.pushType) };
    }
    return { status: "ready" as const, kind: job.kind, request };
  },
});

export const markDelivered = internalMutation({
  args: {
    jobId: v.id("deliveryJobs"),
    apnsStatus: v.number(),
    apnsId: v.optional(v.string()),
    now: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (!job?.userId) return null;
    await ctx.db.patch(job._id, {
      status: "done",
      apnsStatus: args.apnsStatus,
      apnsId: args.apnsId,
      updatedAt: args.now,
    });
    if (job.activityId) {
      const activityId = job.activityId;
      const activity = await ctx.db
        .query("liveActivities")
        .withIndex("by_user_id_and_device_id_and_activity_id", (query) =>
          query.eq("userId", job.userId).eq("deviceId", job.deviceId).eq("activityId", activityId),
        )
        .unique();
      if (activity && activity.activityPushToken === job.expectedToken) {
        await ctx.db.patch(activity._id, {
          lastAggregate: job.aggregate,
          lastDeliveryAt: args.now,
          ...(job.kind === "live_activity_update" ? { emptyStateLeaseUntil: undefined } : {}),
          ...(job.kind === "live_activity_end" && activity.endedAt === undefined
            ? { endedAt: args.now }
            : {}),
          updatedAt: args.now,
        });
      }
    }
    return null;
  },
});

export const markPermanentFailure = internalMutation({
  args: {
    jobId: v.id("deliveryJobs"),
    apnsStatus: v.number(),
    error: v.string(),
    invalidateToken: v.boolean(),
    now: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (!job?.userId) return null;
    await ctx.db.patch(job._id, {
      status: "dead",
      apnsStatus: args.apnsStatus,
      lastError: args.error,
      updatedAt: args.now,
    });
    if (!args.invalidateToken) return null;
    if (job.activityId) {
      const activityId = job.activityId;
      const activity = await ctx.db
        .query("liveActivities")
        .withIndex("by_user_id_and_device_id_and_activity_id", (query) =>
          query.eq("userId", job.userId).eq("deviceId", job.deviceId).eq("activityId", activityId),
        )
        .unique();
      if (activity?.activityPushToken === job.expectedToken) {
        await ctx.db.patch(activity._id, { endedAt: args.now, updatedAt: args.now });
      }
    } else {
      const device = await ctx.db
        .query("devices")
        .withIndex("by_user_id_and_device_id", (query) =>
          query.eq("userId", job.userId).eq("deviceId", job.deviceId),
        )
        .unique();
      if (job.kind === "live_activity_start" && device?.pushToStartToken === job.expectedToken) {
        await ctx.db.patch(device._id, {
          pushToStartToken: undefined,
          pushToStartIssuedAt: undefined,
          updatedAt: args.now,
        });
      } else if (device?.pushToken === job.expectedToken) {
        await ctx.db.patch(device._id, { pushToken: undefined, updatedAt: args.now });
      }
    }
    return null;
  },
});

const completionContextValidator = v.object({ jobId: v.id("deliveryJobs") });

export const completeJob = apnsPool.defineOnComplete<
  DataModel,
  typeof completionContextValidator,
  typeof apnsDeliveryResultValidator
>({
  context: completionContextValidator,
  returnValue: apnsDeliveryResultValidator,
  handler: async (ctx, { context, result }) => {
    const job = await ctx.db.get(context.jobId);
    if (!job || job.status === "done" || job.status === "dead" || job.status === "stale") return;
    if (result.kind === "success") return;
    await ctx.db.patch(job._id, {
      status: "dead",
      lastError: result.kind === "failed" ? result.error : "canceled",
      updatedAt: Date.now(),
    });
  },
});
