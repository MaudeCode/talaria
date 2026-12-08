import workpoolTest from "@convex-dev/workpool/test";
import { convexTest } from "convex-test";

import type { WithoutSystemFields } from "convex/server";

import { internal } from "../convex/_generated/api";
import type { Doc, Id, TableNames } from "../convex/_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../convex/_generated/server";
import { recordCompletion } from "../convex/completions";
import { defaultNotificationPreferences, type SessionPhase } from "../convex/lib/model";
import { pickFields, storedSessionStateValidator } from "../convex/lib/validators";
import schema from "../convex/schema";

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

type Fields<Table extends TableNames> = Partial<WithoutSystemFields<Doc<Table>>>;
let serial = 0;
const unique = (prefix: string) => `${prefix}-${++serial}`;

// One builder per table a test seeds: each fills every required field, timestamps from `at`, and an id or token the
// test leaves out is unique per call. A test names only the fields its assertions read.
export function rows(at = now) {
  return {
    user: (ctx: MutationCtx, fields: Fields<"relayUsers"> = {}) => ctx.db.insert("relayUsers", {
      userId: "user-1", appleSubjectHash: unique("apple"), createdAt: at, updatedAt: at, ...fields,
    }),
    userSession: (ctx: MutationCtx, fields: Fields<"userSessions"> = {}) => ctx.db.insert("userSessions", {
      userId: "user-1", sessionId: unique("session"), tokenHash: unique("token"), expiresAt: at + 60_000, createdAt: at, ...fields,
    }),
    invitation: (ctx: MutationCtx, fields: Fields<"publisherInvitations"> = {}) => ctx.db.insert("publisherInvitations", {
      userId: "user-1", publisherId, tokenHash: unique("invitation"), expiresAt: at + 60_000, createdAt: at, ...fields,
    }),
    publisher: (ctx: MutationCtx, fields: Fields<"publishers"> = {}) => ctx.db.insert("publishers", {
      version: 2, ownerUserId: "user-1", publisherId, label: "Home", enabled: true, createdAt: at, updatedAt: at, ...fields,
    }),
    publisherKey: (ctx: MutationCtx, fields: Fields<"publisherKeys"> = {}) => ctx.db.insert("publisherKeys", {
      version: 2, ownerUserId: "user-1", publisherId, keyId: unique("key"), publicKey: "public-key", createdAt: at, ...fields,
    }),
    grant: (ctx: MutationCtx, fields: Fields<"publisherGrants"> = {}) => ctx.db.insert("publisherGrants", {
      userId: "user-1", publisherOwnerUserId: "user-1", publisherId, profileId: "profile-1", createdAt: at, updatedAt: at, ...fields,
    }),
    device: (ctx: MutationCtx, fields: Fields<"devices"> = {}) => ctx.db.insert("devices", {
      userId: "user-1", deviceId: unique("device"), label: "iPhone", preferences: defaultNotificationPreferences,
      createdAt: at, updatedAt: at, ...fields,
    }),
    exclusion: (ctx: MutationCtx, fields: Fields<"devicePublisherExclusions"> & { deviceId: string }) =>
      ctx.db.insert("devicePublisherExclusions", { userId: "user-1", publisherId, createdAt: at, ...fields }),
    state: (ctx: MutationCtx, fields: Fields<"sessionStates"> = {}) => {
      const sessionId = fields.sessionId ?? unique("session");
      const eventId = fields.eventId ?? unique("event");
      return ctx.db.insert("sessionStates", {
        version: 2, userId: "user-1", profileId: "profile-1", publisherId, publisherLabel: "Home", deleted: false,
        sessionId, eventId, runKey: eventId, revision: 1, title: sessionId, phase: "running", updatedAt: at, receivedAt: at,
        deepLink: `/sessions/${sessionId}`, expiresAt: at + 60_000, ...fields,
      });
    },
    // The outcome publication records for a terminal state, under the grant that received it.
    outcome: async (ctx: MutationCtx, grantId: Id<"publisherGrants">, stateId: Id<"sessionStates">) => {
      const [grant, state] = await Promise.all([ctx.db.get(grantId), ctx.db.get(stateId)]);
      await recordCompletion(ctx, grant!, state!, state!.runKey);
    },
    activity: (ctx: MutationCtx, fields: Fields<"liveActivities"> & { deviceId: string }) => ctx.db.insert("liveActivities", {
      userId: "user-1", activityId: unique("activity"), mode: "all_running", attributesType: "TalariaAggregateActivityAttributes",
      schemaVersion: 1, activityPushToken: unique("activity-token"), createdAt: at, updatedAt: at, ...fields,
    }),
  };
}

// One user's publisher, grant, phone and two running sessions: the shared seed for delivery suites.
export async function seed(device: { pushToken?: string; pushToStartToken?: string; activity: boolean }) {
  const backend = convexTest(schema, modules);
  workpoolTest.register(backend, "apnsWorkpool");
  const insert = rows();
  await backend.run(async (ctx) => {
    await insert.publisher(ctx);
    await insert.publisherKey(ctx, { keyId: "key-1", activatedAt: now });
    await insert.grant(ctx);
    await insert.device(ctx, {
      deviceId: "device-1", bundleId: "dev.kil.talaria", apsEnvironment: "production",
      pushToken: device.pushToken, pushToStartToken: device.pushToStartToken,
      preferences: { ...defaultNotificationPreferences, notificationsEnabled: true },
    });
    if (device.activity) await insert.activity(ctx, { deviceId: "device-1", activityId: "activity-1", activityPushToken: "activity-token" });
    for (const sessionId of ["session-1", "session-2"]) {
      await insert.state(ctx, { sessionId, eventId: `${sessionId}-event-1`, expiresAt: now + 180_000 });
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

// The transition publication schedules after storing a session's state: it carries that state.
export async function storedTransition(backend: Backend, key: SessionKey, previousPhase?: SessionPhase) {
  const state = await backend.run((ctx) => storedState(ctx, key));
  return { publisherId: key.publisherId, sessionId: key.sessionId, previousPhase, state: pickFields(storedSessionStateValidator, state!) };
}

// The session state Relay committed for one publisher session, or null once it is gone or deleted.
export async function readState(backend: Backend, key: SessionKey) {
  const state = await backend.run((ctx) => storedState(ctx, key));
  return state && !state.deleted ? state : null;
}
