import workpoolTest from "@convex-dev/workpool/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";
import { readState } from "./relayFixture";
import { defaultNotificationPreferences } from "../convex/lib/model";
import { webcrypto } from "node:crypto";
import { bytesToBase64Url, sha256 } from "../convex/lib/crypto";
import { makeAggregate } from "../convex/lib/aggregate";

const modules = import.meta.glob("../convex/**/*.ts");

it("atomically caps cumulative publisher states while allowing updates and revocation", async () => {
  const { backend } = await fixture();
  const now = Date.now();
  const request = (nonce: string) => ({ publisherOwnerUserId: "owner", publisherId: "https://hermes.example", profileId: "profile", keyId: "key", nonce, nonceExpiresAt: now + 60_000, receivedAt: now });
  const content = (sessionId: string) => ({ sessionId, streamId: sessionId, title: "Original", phase: "running" as const, activityPhase: "running" as const, startedAt: now, updatedAt: now, deepLink: `/sessions/${sessionId}` });
  const state = (sessionId: string, revision = 1) => ({ ...content(sessionId), eventId: `${sessionId}-${revision}`, revision });
  await backend.mutation(internal.publishers.acceptSnapshot, { ...request("first"), snapshotId: "first", states: Array.from({ length: 500 }, (_, index) => state(`session-${index}`)) });
  await expect(backend.mutation(internal.publishers.acceptSnapshot, {
    ...request("overflow"), snapshotId: "overflow", states: [{ ...state("session-0", 2), title: "Must roll back" }, ...Array.from({ length: 499 }, (_, index) => state(`extra-${index}`))],
  })).rejects.toThrow("too_many_states");
  expect(await backend.run((ctx) => ctx.db.query("sessionStates").take(501))).toHaveLength(500);
  expect(await readState(backend, { userId: "user", publisherId: "https://hermes.example", sessionId: "session-0" })).toMatchObject({ revision: 1, title: "Original" });
  expect((await backend.run((ctx) => ctx.db.query("publisherNonces").take(10))).some((row) => row.nonce === "overflow")).toBe(false);
  await expect(backend.mutation(internal.publishers.acceptState, {
    ...request("single-overflow"), sessionId: "extra", eventId: "extra-1", revision: 1, state: content("extra"),
  })).rejects.toThrow("too_many_states");
  expect(await backend.mutation(internal.publishers.acceptSnapshot, { ...request("update"), snapshotId: "update", states: [{ ...state("session-0", 2), title: "Updated" }] })).toEqual({ status: "accepted" });
  expect(await backend.mutation(internal.subscriptions.revokePublisher, { userId: "user", publisherId: "https://hermes.example", now })).toEqual({ ok: true });
  expect(await backend.run((ctx) => ctx.db.query("publisherGrants").first())).toBeNull();
});

it.each(["all_running", "per_session"] as const)("expires abandoned background state without promoting retained completion (%s)", async (mode) => {
  const { backend, publish, list } = await fixture();
  if (mode === "per_session") await backend.run(async (ctx) => {
    const activity = await ctx.db.query("liveActivities").first();
    await ctx.db.patch(activity!._id, { mode, publisherId: "https://hermes.example", sessionId: "session", streamId: "run-1", attributesType: "AgentRunActivityAttributes" });
  });
  await publish("completed", "run-1", "session", "running");
  const now = Date.now();
  const stored = await backend.run((ctx) => ctx.db.query("sessionStates").first());
  expect(stored!.expiresAt).toBeLessThanOrEqual(now + 24 * 60 * 60_000);
  vi.setSystemTime(now + 3 * 60_000 + 1);
  await backend.mutation(internal.cleanup.prune, {});
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  expect(makeAggregate(await backend.query(internal.publishers.listCurrentStates, { userId: "user", now: Date.now() }), Date.now(), true)).toMatchObject({ isFinal: false, isStale: true });
  vi.setSystemTime(now + 24 * 60 * 60_000 + 1);
  await backend.mutation(internal.cleanup.prune, {});
  expect(await backend.run((ctx) => ctx.db.query("sessionStates").take(1))).toEqual([]);
  expect(await backend.query(internal.publishers.listCurrentStates, { userId: "user", now: Date.now() })).toEqual([]);
  expect((await list())!.completions[0]!.row.phase).toBe("completed");
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  const jobs = await backend.run((ctx) => ctx.db.query("deliveryJobs").take(20));
  const end = jobs.find((job) => job.kind === "live_activity_end")!;
  expect(end).toBeDefined();
  expect(JSON.parse(end.request.payloadJson).aps).not.toHaveProperty("content-state");
});

it.each(["all_running", "per_session"] as const)("keeps unconfirmed background activity stale after its publisher lease expires (%s)", async (mode) => {
  const { backend, publish, list } = await fixture();
  if (mode === "per_session") await backend.run(async (ctx) => {
    const activity = await ctx.db.query("liveActivities").first();
    await ctx.db.patch(activity!._id, { mode, publisherId: "https://hermes.example", sessionId: "session", streamId: "run-1", attributesType: "AgentRunActivityAttributes" });
  });
  await publish("running");
  await publish("completed", "run-1", "session", "running");
  vi.setSystemTime(Date.now() + 3 * 60_000 + 1);
  const current = () => backend.query(internal.publishers.listCurrentStates, { userId: "user", now: Date.now() });
  expect(makeAggregate(await current(), Date.now(), true)).toMatchObject({ activeCount: 0, isFinal: false, rows: [{ phase: "stale" }] });
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  const jobs = await backend.run((ctx) => ctx.db.query("deliveryJobs").take(20));
  expect(jobs.some((job) => job.kind === "live_activity_end")).toBe(false);
  const update = jobs.find((job) => job.kind === "live_activity_update")!;
  expect(JSON.parse(update.request.payloadJson).aps).toMatchObject({ event: "update", "content-state": { isFinal: false, isStale: true, ...(mode === "per_session" ? {} : { activeCount: 0, rows: [{ phase: "stale" }] }) } });
  const inbox = (await list())!;
  expect(inbox.completions[0]?.row.phase).toBe("completed");
  await backend.mutation(internal.completions.acknowledge, { userId: "user", deviceId: "device", ids: inbox.completions.map((row) => row.id) });
  await backend.mutation(internal.cleanup.prune, {});
  expect(makeAggregate(await current(), Date.now(), true)).toMatchObject({ activeCount: 0, isFinal: false, rows: [{ phase: "stale" }] });
  await publish("completed", "run-1", "session", "running");
  expect(makeAggregate(await current(), Date.now(), true)).toMatchObject({ activeCount: 1, isFinal: false, rows: [{ phase: "running" }] });
  await publish("completed", "run-1", "session", "completed");
  expect(await current()).toEqual([]);
});

it("tombstone ingestion clears stale activity after its completion has been acknowledged", async () => {
  const { backend, publish, list } = await fixture();
  await publish("completed", "run-1", "session", "running");
  const inbox = (await list())!;
  await backend.mutation(internal.completions.acknowledge, { userId: "user", deviceId: "device", ids: inbox.completions.map((row) => row.id) });
  vi.setSystemTime(Date.now() + 3 * 60_000 + 1);
  const current = () => backend.query(internal.publishers.listCurrentStates, { userId: "user", now: Date.now() });
  expect(makeAggregate(await current(), Date.now(), true)?.isFinal).toBe(false);
  expect(await backend.mutation(internal.publishers.acceptState, {
    publisherOwnerUserId: "owner", publisherId: "https://hermes.example", profileId: "profile", keyId: "key",
    nonce: "deleted-session", nonceExpiresAt: Date.now() + 60_000, receivedAt: Date.now(),
    sessionId: "session", eventId: "deleted-session", revision: 2, state: null,
  })).toEqual({ status: "accepted" });
  expect(await current()).toEqual([]);
  expect((await list())?.completions).toEqual([]);
});

// Tests drive delivery explicitly; queued workpool callbacks must not outlive their test.
// Each test's backends drain on the fake clock, with APNs credentials blanked so drained jobs never reach transport.
const backends: ReturnType<typeof convexTest>[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  for (const key of ["APNS_TEAM_ID", "APNS_KEY_ID", "APNS_PRIVATE_KEY"]) vi.stubEnv(key, "");
});
afterEach(async () => {
  try {
    for (const backend of backends.splice(0)) await backend.finishAllScheduledFunctions(vi.runAllTimers);
    expect(vi.getTimerCount(), "scheduled work left on the test clock").toBe(0);
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

async function fixture() {
  const backend = convexTest(schema, modules);
  backends.push(backend);
  workpoolTest.register(backend, "apnsWorkpool");
  const now = Date.now();
  await backend.run(async (ctx) => {
    await ctx.db.insert("publishers", { version: 2, ownerUserId: "owner", publisherId: "https://hermes.example", label: "Test", enabled: true, createdAt: now, updatedAt: now });
    await ctx.db.insert("publisherKeys", { version: 2, ownerUserId: "owner", publisherId: "https://hermes.example", keyId: "key", publicKey: "test", activatedAt: now, createdAt: now });
    await ctx.db.insert("publisherGrants", { userId: "user", publisherOwnerUserId: "owner", publisherId: "https://hermes.example", profileId: "profile", createdAt: now, updatedAt: now });
    await ctx.db.insert("relayUsers", { userId: "user", appleSubjectHash: "synthetic", createdAt: now, updatedAt: now });
    await ctx.db.insert("userSessions", { userId: "user", sessionId: "auth", tokenHash: await sha256("token"), expiresAt: now + 10 ** 9, createdAt: now });
    await ctx.db.insert("devices", { userId: "user", deviceId: "device", label: "Test", bundleId: "dev.kil.talaria", apsEnvironment: "sandbox", preferences: defaultNotificationPreferences, createdAt: now, updatedAt: now });
    await ctx.db.insert("liveActivities", { userId: "user", deviceId: "device", activityId: "activity", mode: "all_running", attributesType: "TalariaAggregateActivityAttributes", schemaVersion: 1, activityPushToken: "synthetic", createdAt: now, updatedAt: now });
  });
  let revision = 0;
  const publish = async (phase: "running" | "completed" | "failed", streamId = "run-1", sessionId = "session", activityPhase?: "running" | "stale" | "completed" | "failed") => {
    revision++;
    await backend.mutation(internal.publishers.acceptSnapshot, {
      publisherOwnerUserId: "owner", publisherId: "https://hermes.example", profileId: "profile", keyId: "key",
      nonce: `nonce-${revision}`, nonceExpiresAt: Date.now() + 60_000, receivedAt: Date.now(), snapshotId: `snapshot-${revision}`,
      states: [{ sessionId, streamId, eventId: `event-${revision}`, revision, title: "Synthetic task", phase, ...(activityPhase ? { activityPhase } : {}), startedAt: now, updatedAt: Date.now(), deepLink: `/sessions/${sessionId}` }],
    });
  };
  const list = () => backend.query(internal.completions.list, { userId: "user", deviceId: "device", paginationOpts: { numItems: 100, cursor: null } });
  return { backend, publish, list, now };
}

it("keeps Done through heartbeat expiry, new runs and replay until exact acknowledgement", async () => {
  vi.setSystemTime(new Date(1_800_000_000_000));
  const { backend, publish, list, now } = await fixture();
  await publish("running");
  await publish("completed");
  const first = (await list())!.completions[0]!;
  expect(first.row.phase).toBe("completed");
  await publish("completed");
  expect((await list())!.completions).toHaveLength(1);
  vi.setSystemTime(new Date(now + 86_400_000));
  await backend.mutation(internal.cleanup.prune, {});
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  const jobs = await backend.run((ctx) => ctx.db.query("deliveryJobs").collect());
  expect(jobs.at(-1)?.kind).toBe("live_activity_update");
  expect(JSON.parse(jobs.at(-1)!.request.payloadJson).aps["content-state"]).toMatchObject({ activeCount: 0, rows: [{ phase: "completed" }] });
  await publish("running", "run-2");
  const beforeAck = await backend.query(internal.publishers.listCurrentStates, { userId: "user", now: Date.now() });
  expect(beforeAck.some((state) => state.phase === "running" && state.streamId === "run-2")).toBe(true);
  await publish("failed", "run-2");
  expect((await list())!.completions).toHaveLength(2);
  expect(await backend.mutation(internal.completions.acknowledge, { userId: "user", deviceId: "device", ids: [first.id] })).toEqual({ ok: true });
  expect((await list())!.completions.map((c) => c.row.phase)).toEqual(["failed"]);
  await publish("completed", "run-1");
  expect((await list())!.completions.map((c) => c.row.phase)).toEqual(["failed"]);
  const second = (await list())!.completions[0]!;
  await backend.mutation(internal.completions.acknowledge, { userId: "user", deviceId: "device", ids: [first.id, second.id] });
  expect((await list())!.completions).toEqual([]);
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  expect((await backend.run((ctx) => ctx.db.query("deliveryJobs").collect())).at(-1)?.kind).toBe("live_activity_end");
});

it("requires a live device and current profile grant for listing and acknowledgement", async () => {
  const { backend, publish, list } = await fixture();
  await publish("completed");
  const completion = (await list())!.completions[0]!;
  expect(await backend.mutation(internal.completions.acknowledge, { userId: "attacker", deviceId: "device", ids: [completion.id] })).toEqual({ ok: false });
  const response = await backend.fetch("/v1/activity-completions", { headers: { authorization: "Bearer token", "x-talaria-device-id": "device" } });
  expect(response.status).toBe(200);
  expect((await response.json()).completions).toHaveLength(1);
  await backend.run(async (ctx) => {
    const grant = await ctx.db.query("publisherGrants").first();
    await ctx.db.patch(grant!._id, { profileId: "another-profile" });
  });
  expect((await list())!.completions).toEqual([]);
  expect(await backend.mutation(internal.completions.acknowledge, { userId: "user", deviceId: "device", ids: [completion.id] })).toEqual({ ok: false });
  await backend.run(async (ctx) => {
    const device = await ctx.db.query("devices").first();
    await ctx.db.patch(device!._id, { revokedAt: Date.now() });
  });
  expect(await list()).toBeNull();
});


it("sends native per-session Done as an update and does not repush unchanged terminal content", async () => {
  vi.setSystemTime(new Date(1_800_000_000_000));
  const { backend, publish, now } = await fixture();
  await backend.run(async (ctx) => {
    const activity = await ctx.db.query("liveActivities").first();
    await ctx.db.patch(activity!._id, { mode: "per_session", publisherId: "https://hermes.example", sessionId: "session", attributesType: "AgentRunActivityAttributes" });
  });
  await publish("running");
  await publish("completed");
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  const jobs = await backend.run((ctx) => ctx.db.query("deliveryJobs").collect());
  expect(jobs).toHaveLength(1);
  const aps = JSON.parse(jobs[0]!.request.payloadJson).aps;
  expect(jobs[0]!.kind).toBe("live_activity_update");
  expect(jobs[0]!.request.priority).toBe("10");
  expect(aps.event).toBe("update");
  expect(aps["content-state"]).toEqual({
    sessionID: "session", sessionTitle: "Synthetic task", status: "complete",
    currentActivity: "Done", responseExcerpt: "", startedAt: 821692800,
    updatedAt: 821692800, isStale: false, isFinal: true,
  });
  await backend.mutation(internal.delivery.markDelivered, { jobId: jobs[0]!._id, apnsStatus: 200, now });
  vi.setSystemTime(new Date(now + 180_000));
  await publish("completed");
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  const afterHeartbeat = await backend.run((ctx) => ctx.db.query("deliveryJobs").collect());
  expect(afterHeartbeat).toHaveLength(1);
  const headers = { authorization: "Bearer token", "x-talaria-device-id": "device" };
  const snapshot = await backend.fetch("/v1/activity-snapshot?mode=per_session&publisherId=https%3A%2F%2Fhermes.example&sessionId=session", { headers });
  expect((await snapshot.json()).aggregate).toMatchObject({ activeCount: 0, rows: [{ phase: "completed" }] });
  const invalid = await backend.fetch("/v1/activity-completions/acknowledge", {
    method: "POST", headers, body: JSON.stringify({ ids: ["not-an-id"] }),
  });
  expect(invalid.status).toBe(400);
});


it("keeps a completed current-session card pinned while a later run starts", async () => {
  const { backend, publish, list, now } = await fixture();
  const registration = { userId: "user", deviceId: "device", mode: "per_session" as const,
    publisherId: "https://hermes.example", sessionId: "session", attributesType: "AgentRunActivityAttributes",
    schemaVersion: 1, seededLocally: false, now };
  expect(await backend.mutation(internal.devices.registerActivity, { ...registration,
    activityId: "activity", activityPushToken: "synthetic", streamId: "run-1" })).toEqual({ ok: true });
  await publish("running");
  await publish("completed");
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  const firstJob = (await backend.run((ctx) => ctx.db.query("deliveryJobs").collect()))[0]!;
  await publish("running", "run-2");
  expect(await backend.mutation(internal.devices.registerActivity, { ...registration,
    activityId: "activity-2", activityPushToken: "synthetic-2", streamId: "run-2" })).toEqual({ ok: true });
  const activities = await backend.run((ctx) => ctx.db.query("liveActivities").collect());
  expect(activities).toHaveLength(2);
  expect(activities.every((activity) => activity.endedAt === undefined)).toBe(true);
  // The older Done job remains valid even while the same session runs a new stream.
  expect(await backend.mutation(internal.delivery.claimJob, { jobId: firstJob._id, now: Date.now() })).toMatchObject({ status: "ready" });
  await backend.mutation(internal.delivery.markDelivered, { jobId: firstJob._id, apnsStatus: 200, now: Date.now() });
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  const jobs = await backend.run((ctx) => ctx.db.query("deliveryJobs").collect());
  expect(jobs.filter((job) => job.kind === "live_activity_end")).toHaveLength(0);
  const newJob = jobs.find((job) => job.activityId === "activity-2")!;
  expect(JSON.parse(newJob.request.payloadJson).aps["content-state"].status).toBe("thinking");
  const first = (await list())!.completions[0]!;
  await backend.mutation(internal.completions.acknowledge, { userId: "user", deviceId: "device", ids: [first.id] });
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  const ends = (await backend.run((ctx) => ctx.db.query("deliveryJobs").collect())).filter((job) => job.kind === "live_activity_end");
  expect(ends.map((job) => job.activityId)).toEqual(["activity"]);
});


it("refreshes corrected terminal outcomes without losing acknowledgement", async () => {
  const { backend, publish, list } = await fixture();
  await publish("failed");
  const first = (await list())!.completions[0]!;
  await publish("completed");
  const corrected = (await list())!.completions[0]!;
  expect(corrected.id).toBe(first.id);
  expect(corrected.row.phase).toBe("completed");
  expect(corrected.row.status).toBe("Done");
  await backend.mutation(internal.completions.acknowledge, { userId: "user", deviceId: "device", ids: [first.id] });
  await publish("failed");
  expect((await list())!.completions).toEqual([]);
  const retained = await backend.run((ctx) => ctx.db.get(first.id));
  expect(retained?.row.phase).toBe("failed");
  expect(retained?.acknowledged).toBe(true);
});


it("acknowledges a session's completions when its signed publisher reports it viewed", async () => {
  vi.setSystemTime(new Date(1_800_000_000_000));
  const { backend, publish, list, now } = await fixture();
  const keys = await webcrypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
  const publicKey = bytesToBase64Url(new Uint8Array(await webcrypto.subtle.exportKey("raw", keys.publicKey)));
  await backend.run(async (ctx) => {
    const key = await ctx.db.query("publisherKeys").first();
    await ctx.db.patch(key!._id, { publicKey });
  });
  const viewed = async (through: number, nonce: string, { sessionId = "session", profileId = "profile", signed = true } = {}) => {
    const path = `/v1/publishers/${encodeURIComponent("https://hermes.example")}/profiles/${profileId}/sessions/${sessionId}/viewed`;
    const body = JSON.stringify({ through });
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const message = ["PUT", path, timestamp, nonce, await sha256(body)].join("\n");
    const signature = bytesToBase64Url(new Uint8Array(await webcrypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(message))));
    const headers = { "content-type": "application/json", "x-talaria-key-id": "key", "x-talaria-timestamp": timestamp,
      "x-talaria-nonce": nonce, ...(signed ? { "x-talaria-signature": signature } : {}) };
    return await backend.fetch(path, { method: "PUT", headers, body });
  };
  const sessions = async () => (await list())!.completions.map((c) => `${c.row.sessionId}:${c.row.phase}`).sort();

  await publish("completed", "run-1", "session");
  await publish("failed", "run-other", "other-session");
  vi.setSystemTime(new Date(now + 60_000));
  await publish("running", "run-2", "session");
  expect(await sessions()).toEqual(["other-session:failed", "session:completed"]);

  expect((await viewed(now, "unsigned", { signed: false })).status).toBe(401);
  const otherProfile = await viewed(now, "other-profile", { profileId: "another-profile" });
  expect(await otherProfile.json()).toEqual({ status: "accepted", acknowledged: 0 });
  expect(await sessions()).toEqual(["other-session:failed", "session:completed"]);

  const response = await viewed(now + 10 ** 9, "viewed-1");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "accepted", acknowledged: 1 });
  expect(await sessions()).toEqual(["other-session:failed"]);
  const scheduled = await backend.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
  expect(scheduled.filter((job) => job.name.includes("recompute") && job.args[0]?.userId === "user").length).toBeGreaterThan(0);
  const running = await backend.query(internal.publishers.listCurrentStates, { userId: "user", now: Date.now() });
  expect(running.some((state) => state.sessionId === "session" && state.phase === "running")).toBe(true);

  // A run finishing after the viewed instant stays until the next view; a replayed nonce changes nothing.
  vi.setSystemTime(new Date(now + 120_000));
  await publish("completed", "run-2", "session");
  expect((await viewed(now + 60_000, "viewed-2")).status).toBe(200);
  expect(await sessions()).toEqual(["other-session:failed", "session:completed"]);
  expect((await viewed(now + 120_000, "viewed-2")).status).toBe(409);
  expect(await sessions()).toEqual(["other-session:failed", "session:completed"]);

  await backend.run(async (ctx) => {
    const publisher = await ctx.db.query("publishers").first();
    await ctx.db.patch(publisher!._id, { enabled: false });
  });
  expect((await viewed(now + 120_000, "disabled")).status).toBe(401);
  await backend.run(async (ctx) => {
    const publisher = await ctx.db.query("publishers").first();
    await ctx.db.patch(publisher!._id, { enabled: true });
  });
  expect(await sessions()).toEqual(["other-session:failed", "session:completed"]);
  expect(await (await viewed(now + 120_000, "viewed-3")).json()).toEqual({ status: "accepted", acknowledged: 1 });
  expect(await sessions()).toEqual(["other-session:failed"]);

  // `through` and `updatedAt` share the publisher's clock, so a publisher running ahead of the relay still clears its view.
  const ahead = Date.now() + 5_000;
  await backend.mutation(internal.publishers.acceptSnapshot, {
    publisherOwnerUserId: "owner", publisherId: "https://hermes.example", profileId: "profile", keyId: "key",
    nonce: "skewed", nonceExpiresAt: Date.now() + 60_000, receivedAt: Date.now(), snapshotId: "skewed",
    states: [{ sessionId: "skewed-session", streamId: "run-skewed", eventId: "skewed", revision: 99, title: "Skewed", phase: "completed", startedAt: ahead, updatedAt: ahead, deepLink: "/sessions/skewed-session" }],
  });
  expect(await (await viewed(ahead + 1, "skewed-view", { sessionId: "skewed-session" })).json()).toEqual({ status: "accepted", acknowledged: 1 });

  // A delayed deletion retry uses a fresh nonce but the same cutoff. It cannot resurrect a row or send an alert.
  const alertCount = await backend.run(async (ctx) => (await ctx.db.query("deliveryJobs").collect()).filter((job) => job.kind === "notification").length);
  expect(await (await viewed(now + 120_000, "viewed-retry")).json()).toEqual({ status: "accepted", acknowledged: 0 });
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  const remainingJobs = await backend.run((ctx) => ctx.db.query("deliveryJobs").collect());
  const aggregate = JSON.parse(remainingJobs.at(-1)!.request.payloadJson).aps["content-state"];
  expect(aggregate.rows.map((row: { sessionId: string }) => row.sessionId)).toEqual(["other-session"]);
  expect(remainingJobs.filter((job) => job.kind === "notification")).toHaveLength(alertCount);
  expect(await (await viewed(now + 120_000, "other-deleted", { sessionId: "other-session" })).json()).toEqual({ status: "accepted", acknowledged: 1 });
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  expect((await list())!.completions).toEqual([]);
  expect((await backend.run((ctx) => ctx.db.query("deliveryJobs").collect())).at(-1)?.kind).toBe("live_activity_end");
});

// TAL-3159: seed completions straight into the table, as many runs of one session as the boundary needs.
async function viewedFixture() {
  const { backend, list, publish, now } = await fixture();
  const grantId = await backend.run(async (ctx) => {
    await ctx.db.insert("publisherGrants", { userId: "user", publisherOwnerUserId: "owner", publisherId: "https://hermes.example", profileId: "other-profile", scopeId: "other-scope", createdAt: now, updatedAt: now });
    return (await ctx.db.query("publisherGrants").first())!._id;
  });
  const seed = (count: number, sessionId: string, updatedAt: number, { grant = grantId as typeof grantId | "other", acknowledged = false } = {}) =>
    backend.run(async (ctx) => {
      const target = grant === "other" ? (await ctx.db.query("publisherGrants").collect()).find((g) => g.profileId === "other-profile")! : (await ctx.db.get(grant))!;
      for (let index = 0; index < count; index++) {
        const streamId = `${sessionId}-${updatedAt}-${acknowledged}-${index}`;
        await ctx.db.insert("completions", {
          userId: "user", grantId: target._id, publisherOwnerUserId: "owner", profileId: target.profileId, acknowledged,
          runKey: JSON.stringify(["owner", target.profileId, sessionId, streamId]), revision: 1,
          row: { publisherId: "https://hermes.example", publisherLabel: "Test", sessionId, streamId, title: "Synthetic task", phase: "completed", status: "Done", updatedAt, deepLink: `/sessions/${sessionId}` },
        });
      }
    });
  const view = (sessionId: string, through: number, nonce: string) => backend.mutation(internal.publishers.acknowledgeViewedSession, {
    publisherOwnerUserId: "owner", publisherId: "https://hermes.example", profileId: "profile", keyId: "key",
    nonce, nonceExpiresAt: Date.now() + 60_000, receivedAt: Date.now(), sessionId, through,
  });
  const pending = async () => {
    const rows = await backend.run((ctx) => ctx.db.query("completions").collect());
    const counts: Record<string, number> = {};
    for (const row of rows.filter((c) => !c.acknowledged)) {
      const key = `${row.profileId}:${row.row.sessionId}:${row.row.updatedAt}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  };
  return { backend, list, publish, now, seed, view, pending };
}

it("acknowledges every eligible run of a viewed session past one 500-row batch (TAL-3159)", async () => {
  vi.setSystemTime(new Date(1_800_000_000_000));
  const { backend, list, publish, now, seed, view, pending } = await viewedFixture();
  await publish("running", "active-run", "active-session");
  // Later runs come first in the session's pending rows, ahead of every eligible one.
  await seed(3, "mixed", now + 1);
  await seed(501, "mixed", now);
  await seed(500, "exact", now);
  await seed(2, "other-session", now);
  await seed(2, "mixed", now, { grant: "other" });
  await seed(4, "mixed", now, { acknowledged: true });

  expect(await view("exact", now, "exact-view")).toEqual({ status: "accepted", acknowledged: 500 });
  expect(await view("mixed", now, "mixed-view")).toEqual({ status: "accepted", acknowledged: 501 });
  expect(await view("mixed", now, "mixed-again")).toEqual({ status: "accepted", acknowledged: 0 });
  expect(await pending()).toEqual({
    [`profile:mixed:${now + 1}`]: 3,
    [`profile:other-session:${now}`]: 2,
    [`other-profile:mixed:${now}`]: 2,
  });
  const acknowledged = await backend.run(async (ctx) => (await ctx.db.query("completions").collect()).filter((c) => c.acknowledged).length);
  expect(acknowledged).toBe(500 + 501 + 4);

  const running = await backend.query(internal.publishers.listCurrentStates, { userId: "user", now: Date.now() });
  expect(running.some((state) => state.sessionId === "active-session" && state.phase === "running")).toBe(true);

  // The inbox and the activity recompute from what is left: later runs, the other session and active work.
  await backend.mutation(internal.delivery.recompute, { userId: "user" });
  const inbox = (await list())!.completions.map((c) => `${c.row.sessionId}:${c.row.updatedAt}`);
  expect(inbox.sort()).toEqual([...Array(3).fill(`mixed:${now + 1}`), ...Array(2).fill(`other-session:${now}`)].sort());
  const jobs = await backend.run((ctx) => ctx.db.query("deliveryJobs").collect());
  const aggregate = JSON.parse(jobs.at(-1)!.request.payloadJson).aps["content-state"];
  expect(aggregate.rows.map((row: { sessionId: string }) => row.sessionId).sort()).toEqual(["active-session", "mixed", "other-session"]);
});

it("acknowledges a viewed set larger than one call's bound in follow-up batches (TAL-3159)", async () => {
  vi.setSystemTime(new Date(1_800_000_000_000));
  const { backend, now, seed, view, pending } = await viewedFixture();
  // One request acknowledges at most 4,000 (docs/http-api.md); the relay finishes the rest without a resent view.
  await seed(4_001, "large", now);
  expect(await view("large", now, "large-view")).toEqual({ status: "accepted", acknowledged: 4_000 });
  await backend.finishAllScheduledFunctions(vi.runAllTimers);
  expect(await pending()).toEqual({});
});

it("prunes acknowledged completions after seven days and keeps pending ones", async () => {
  vi.setSystemTime(new Date(1_800_000_000_000));
  const { backend, publish, list, now } = await fixture();
  await publish("completed", "run-1", "old-acknowledged");
  await publish("completed", "run-2", "old-pending");
  const old = (await list())!.completions.find((c) => c.row.sessionId === "old-acknowledged")!;
  await backend.mutation(internal.completions.acknowledge, { userId: "user", deviceId: "device", ids: [old.id] });
  vi.setSystemTime(new Date(now + 7 * 86_400_000 + 1));
  await publish("completed", "run-3", "recent-acknowledged");
  const recent = (await list())!.completions.find((c) => c.row.sessionId === "recent-acknowledged")!;
  await backend.mutation(internal.completions.acknowledge, { userId: "user", deviceId: "device", ids: [recent.id] });
  await backend.mutation(internal.cleanup.prune, {});
  const remaining = await backend.run((ctx) => ctx.db.query("completions").collect());
  expect(remaining.map((c) => c.row.sessionId).sort()).toEqual(["old-pending", "recent-acknowledged"]);
});

it("prunes completions whose grant is gone or now names another profile", async () => {
  const { backend, publish } = await fixture();
  await publish("completed");
  await backend.run(async (ctx) => {
    const valid = (await ctx.db.query("completions").first())!;
    const { _id, _creationTime, ...copy } = valid;
    for (let index = 0; index < 100; index++) await ctx.db.insert("completions", { ...copy, runKey: `valid-${index}` });
    await ctx.db.insert("completions", { ...copy, runKey: "mismatched", profileId: "old-profile" });
    const revoked = await ctx.db.insert("publisherGrants", { userId: "user", publisherOwnerUserId: "owner", publisherId: "https://hermes.example", profileId: "profile", createdAt: 0, updatedAt: 0 });
    await ctx.db.insert("completions", { ...copy, runKey: "missing", grantId: revoked });
    await ctx.db.delete(revoked);
  });
  // The sweep resumes where the previous run stopped, so orphans past the first page are still reached.
  await backend.mutation(internal.cleanup.prune, {});
  const orphanKeys = async () => (await backend.run((ctx) => ctx.db.query("completions").collect()))
    .filter((c) => c.runKey === "mismatched" || c.runKey === "missing").map((c) => c.runKey);
  expect(await orphanKeys()).toEqual(["mismatched", "missing"]);
  await backend.mutation(internal.cleanup.prune, {});
  expect(await orphanKeys()).toEqual([]);
  expect(await backend.run((ctx) => ctx.db.query("completions").collect())).toHaveLength(101);
  expect(await backend.run((ctx) => ctx.db.query("pruneCursors").collect())).toEqual([]);
});

it("deletes a revoked publisher's completions", async () => {
  const { backend, publish } = await fixture();
  await publish("completed");
  expect(await backend.run((ctx) => ctx.db.query("completions").collect())).toHaveLength(1);
  expect(await backend.mutation(internal.subscriptions.revokePublisher, { userId: "user", publisherId: "https://hermes.example", now: Date.now() })).toEqual({ ok: true });
  expect(await backend.run((ctx) => ctx.db.query("completions").collect())).toEqual([]);
});

it("keeps terminal history and acknowledgement while the session activity still works (TAL-1520)", async () => {
  const { backend, publish, list } = await fixture();
  await publish("running");
  await publish("completed", "run-1", "session", "running");
  let states = await backend.query(internal.publishers.listCurrentStates, { userId: "user", now: Date.now() });
  expect(states).toContainEqual(expect.objectContaining({ phase: "completed", activityPhase: "running" }));
  const inbox = (await list())!;
  expect(inbox.completions[0]?.row.phase).toBe("completed");
  await backend.mutation(internal.completions.acknowledge, { userId: "user", deviceId: "device", ids: inbox.completions.map((row) => row.id) });
  states = await backend.query(internal.publishers.listCurrentStates, { userId: "user", now: Date.now() });
  expect(states).toHaveLength(1);
  expect(states[0]?.activityPhase).toBe("running");
  await publish("completed", "run-1", "session", "stale");
  await publish("completed", "run-1", "session", "running");
  await publish("completed", "run-1", "session", "completed");
  expect((await list())?.completions).toEqual([]);
});
