import workpoolTest from "@convex-dev/workpool/test";
import { convexTest } from "convex-test";

import { internal } from "../convex/_generated/api";
import type { QueryCtx } from "../convex/_generated/server";
import { defaultNotificationPreferences, type SessionPhase } from "../convex/lib/model";
import schema from "../convex/schema";

// One user's publisher, grant, phone and two running sessions: the shared seed for delivery suites.
const modules = import.meta.glob("../convex/**/*.ts");
export const now = 1_800_000_000_000;
export const publisherId = "https://hermes.example";
export const publish = {
  publisherOwnerUserId: "user-1",
  publisherId,
  profileId: "profile-1",
  keyId: "key-1",
  nonceExpiresAt: now + 600_000,
};

export async function seed(device: { pushToken?: string; pushToStartToken?: string; activity: boolean }) {
  const backend = convexTest(schema, modules);
  workpoolTest.register(backend, "apnsWorkpool");
  await backend.run(async (ctx) => {
    await ctx.db.insert("publishers", { version: 2, ownerUserId: "user-1", publisherId, label: "Home", enabled: true, createdAt: now, updatedAt: now });
    await ctx.db.insert("publisherKeys", { version: 2, ownerUserId: "user-1", publisherId, keyId: "key-1", publicKey: "public-key", activatedAt: now, createdAt: now });
    await ctx.db.insert("publisherGrants", { publisherOwnerUserId: "user-1", userId: "user-1", publisherId, profileId: "profile-1", createdAt: now, updatedAt: now });
    await ctx.db.insert("devices", {
      userId: "user-1", deviceId: "device-1", label: "iPhone", bundleId: "dev.kil.talaria", apsEnvironment: "production",
      pushToken: device.pushToken, pushToStartToken: device.pushToStartToken,
      preferences: { ...defaultNotificationPreferences, notificationsEnabled: true }, createdAt: now, updatedAt: now,
    });
    if (device.activity) {
      await ctx.db.insert("liveActivities", {
        userId: "user-1", deviceId: "device-1", activityId: "activity-1", mode: "all_running",
        attributesType: "TalariaAggregateActivityAttributes", schemaVersion: 1, activityPushToken: "activity-token", createdAt: now, updatedAt: now,
      });
    }
    for (const sessionId of ["session-1", "session-2"]) {
      await ctx.db.insert("sessionStates", {
        version: 2, userId: "user-1", profileId: "profile-1", deleted: false, publisherId, publisherLabel: "Home",
        sessionId, eventId: `${sessionId}-event-1`, revision: 1, title: sessionId, phase: "running", updatedAt: now,
        deepLink: `/sessions/${sessionId}`, expiresAt: now + 180_000, receivedAt: now,
      });
    }
  });
  return backend;
}

export type Backend = Awaited<ReturnType<typeof seed>>;

const processed = new WeakMap<Backend, Set<string>>();

// Runs each delivery mutation the relay scheduled since the last call, once: recomputes, session-started pushes and
// server notices.
export async function runScheduledRecomputes(backend: Backend) {
  const seen = processed.get(backend) ?? new Set<string>();
  processed.set(backend, seen);
  const scheduled = await backend.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect());
  for (const job of scheduled) {
    if (seen.has(job._id)) continue;
    const args = (job.args as [never])[0];
    if (job.name === "delivery:recompute") await backend.mutation(internal.delivery.recompute, args);
    else if (job.name === "delivery:enqueueSessionStarted") await backend.mutation(internal.delivery.enqueueSessionStarted, args);
    else if (job.name === "delivery:enqueueServerNotice") await backend.mutation(internal.delivery.enqueueServerNotice, args);
    else continue;
    seen.add(job._id);
  }
}

export function snapshotState(sessionId: string, revision: number, phase: SessionPhase, alertEligible?: boolean, streamId?: string) {
  return { sessionId, eventId: `${sessionId}-event-${revision}`, revision, title: sessionId, phase, startedAt: now, updatedAt: now + revision, deepLink: `/sessions/${sessionId}`, ...(alertEligible === undefined ? {} : { alertEligible }), ...(streamId === undefined ? {} : { streamId }) };
}

type SessionKey = { userId: string; publisherId: string; sessionId: string };

// One publisher session's stored row, deleted or not. Relay reads states through their scope, so a test without one filters.
export function storedState(ctx: QueryCtx, key: SessionKey) {
  return ctx.db.query("sessionStates").filter((q) => q.and(
    q.eq(q.field("userId"), key.userId), q.eq(q.field("publisherId"), key.publisherId), q.eq(q.field("sessionId"), key.sessionId),
  )).unique();
}

// The session state Relay committed for one publisher session, or null once it is gone or deleted.
export async function readState(backend: Backend, key: SessionKey) {
  const state = await backend.run((ctx) => storedState(ctx, key));
  return state && state.version === 2 && !state.deleted ? state : null;
}
