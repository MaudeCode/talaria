import { v } from "convex/values";

import { internal } from "./_generated/api";
import { internalMutation, internalQuery } from "./_generated/server";
import { grantAllowsSession, removeGrantSession, scopedStates } from "./lib/publisherScopes";
import { publisherForGrant } from "./lib/publisherVisibility";

const MAX_PUBLISHERS = 500;

const subscriptionValidator = v.object({
  publisherId: v.string(),
  label: v.string(),
  subscribed: v.boolean(),
  canRevokeKeys: v.optional(v.boolean()),
});

export const listForDevice = internalQuery({
  args: { userId: v.string(), deviceId: v.string(), relaySessionId: v.optional(v.string()) },
  returns: v.union(
    v.null(),
    v.array(subscriptionValidator),
  ),
  handler: async (ctx, args) => {
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_id_and_device_id", (query) =>
        query.eq("userId", args.userId).eq("deviceId", args.deviceId),
      )
      .unique();
    if (!device || device.revokedAt !== undefined) return null;
    const [grants, exclusions, ownedPublishers] = await Promise.all([
      ctx.db
        .query("publisherGrants")
        .withIndex("by_user_id_and_publisher_id", (query) => query.eq("userId", args.userId))
        .take(MAX_PUBLISHERS),
      ctx.db
        .query("devicePublisherExclusions")
        .withIndex("by_user_id_and_device_id_and_publisher_id", (query) =>
          query.eq("userId", args.userId).eq("deviceId", args.deviceId),
        )
        .take(MAX_PUBLISHERS),
      ctx.db.query("publishers")
        .withIndex("by_version_and_owner_user_id_and_publisher_id", (query) =>
          query.eq("version", 2).eq("ownerUserId", args.userId),
        ).take(MAX_PUBLISHERS),
    ]);
    const excluded = new Set(exclusions.map((item) => item.publisherId));
    const sessionId = device.sessionId === args.relaySessionId ? args.relaySessionId : undefined;
    const publishers = await Promise.all(grants.filter((grant) => grantAllowsSession(grant, sessionId))
      .map((grant) => publisherForGrant(ctx, grant)));
    const subscriptions = new Map<string, { publisherId: string; label: string; subscribed: boolean; canRevokeKeys: boolean }>(publishers.flatMap((publisher) => publisher?.enabled ? [[publisher.publisherId, {
      publisherId: publisher.publisherId,
      label: publisher.label,
      subscribed: !excluded.has(publisher.publisherId),
      canRevokeKeys: false,
    }] as const] : []));
    for (const publisher of ownedPublishers) {
      if (!publisher.enabled) continue;
      const subscription = subscriptions.get(publisher.publisherId);
      subscriptions.set(publisher.publisherId, {
        publisherId: publisher.publisherId,
        label: subscription?.label ?? publisher.label,
        subscribed: subscription?.subscribed ?? false,
        canRevokeKeys: true,
      });
    }
    return [...subscriptions.values()];
  },
});

export const excludedPublisherIds = internalQuery({
  args: { userId: v.string(), deviceId: v.string() },
  returns: v.union(v.null(), v.array(v.string())),
  handler: async (ctx, args) => {
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_id_and_device_id", (query) =>
        query.eq("userId", args.userId).eq("deviceId", args.deviceId),
      )
      .unique();
    if (!device || device.revokedAt !== undefined) return null;
    const exclusions = await ctx.db
      .query("devicePublisherExclusions")
      .withIndex("by_user_id_and_device_id_and_publisher_id", (query) =>
        query.eq("userId", args.userId).eq("deviceId", args.deviceId),
      )
      .take(MAX_PUBLISHERS);
    return exclusions.map((item) => item.publisherId);
  },
});

export const setForDevice = internalMutation({
  args: {
    userId: v.string(),
    deviceId: v.string(),
    publisherId: v.string(),
    relaySessionId: v.optional(v.string()),
    subscribed: v.boolean(),
    now: v.number(),
  },
  returns: v.object({ ok: v.boolean(), reason: v.optional(v.string()) }),
  handler: async (ctx, args) => {
    const [device, grants, exclusion] = await Promise.all([
      ctx.db
        .query("devices")
        .withIndex("by_user_id_and_device_id", (query) =>
          query.eq("userId", args.userId).eq("deviceId", args.deviceId),
        )
        .unique(),
      ctx.db.query("publisherGrants").withIndex("by_user_id_and_publisher_id", (q) =>
        q.eq("userId", args.userId).eq("publisherId", args.publisherId)).take(MAX_PUBLISHERS),
      ctx.db
        .query("devicePublisherExclusions")
        .withIndex("by_user_id_and_device_id_and_publisher_id", (query) =>
          query
            .eq("userId", args.userId)
            .eq("deviceId", args.deviceId)
            .eq("publisherId", args.publisherId),
        )
        .unique(),
    ]);
    if (!grants.length) return { ok: false, reason: "publisher_not_enrolled" };
    if (!device) return { ok: false, reason: "device_not_registered" };
    if (device.revokedAt !== undefined) return { ok: false, reason: "device_revoked" };
    const sessionId = device.sessionId === args.relaySessionId ? args.relaySessionId : undefined;
    const eligible = grants.filter((grant) => grantAllowsSession(grant, sessionId));
    if (!eligible.length) return { ok: false, reason: "publisher_not_enrolled" };
    if (!(await Promise.all(eligible.map((grant) => publisherForGrant(ctx, grant)))).some((publisher) => publisher?.enabled)) {
      return { ok: false, reason: "publisher_disabled" };
    }
    if (args.subscribed) {
      if (exclusion) await ctx.db.delete(exclusion._id);
    } else if (!exclusion) {
      await ctx.db.insert("devicePublisherExclusions", {
        userId: args.userId,
        deviceId: args.deviceId,
        publisherId: args.publisherId,
        createdAt: args.now,
      });
    }
    await ctx.scheduler.runAfter(0, internal.delivery.recompute, { userId: args.userId });
    return { ok: true };
  },
});

export const revokePublisher = internalMutation({
  args: { userId: v.string(), publisherId: v.string(), relaySessionId: v.optional(v.string()), now: v.number() },
  returns: v.object({ ok: v.boolean(), reason: v.optional(v.string()) }),
  handler: async (ctx, args) => {
    const grants = await ctx.db
      .query("publisherGrants")
      .withIndex("by_user_id_and_publisher_id", (query) =>
        query.eq("userId", args.userId).eq("publisherId", args.publisherId),
      )
      .take(MAX_PUBLISHERS + 1);
    if (grants.length > MAX_PUBLISHERS) return { ok: false, reason: "too_many_scopes" };
    const scoped = grants.filter((grant) => grant.scopeId !== undefined && grantAllowsSession(grant, args.relaySessionId));
    if (scoped.length && args.relaySessionId) {
      for (const grant of scoped) await removeGrantSession(ctx, grant, args.relaySessionId, args.now);
      await ctx.scheduler.runAfter(0, internal.delivery.recompute, { userId: args.userId });
      return { ok: true };
    }
    const grant = grants.find((row) => row.scopeId === undefined);
    if (!grant || grant.retiredAt !== undefined) return { ok: false };
    const [states, exclusions] = await Promise.all([
      scopedStates(ctx, args.userId, grant).take(MAX_PUBLISHERS + 1),
      ctx.db.query("devicePublisherExclusions")
        .withIndex("by_user_id_and_publisher_id_and_device_id", (query) =>
          query.eq("userId", args.userId).eq("publisherId", args.publisherId),
        )
        .take(MAX_PUBLISHERS + 1),
    ]);
    if (states.length > MAX_PUBLISHERS) return { ok: false, reason: "too_many_states" };
    if (exclusions.length > MAX_PUBLISHERS) return { ok: false, reason: "too_many_exclusions" };
    await ctx.db.delete(grant._id);
    // ponytail: one revocation deletes up to 1,000 completions; prune sweeps any remainder as orphans.
    const completions = await ctx.db.query("completions")
      .withIndex("by_grant_id_and_run_key", (query) => query.eq("grantId", grant._id))
      .take(1_000);
    for (const completion of completions) await ctx.db.delete(completion._id);
    for (const exclusion of exclusions) {
      if (exclusion.publisherId === args.publisherId) await ctx.db.delete(exclusion._id);
    }
    for (const state of states) {
      if (!state.deleted) {
        await ctx.db.patch(state._id, {
          deleted: true,
          expiresAt: args.now,
          terminalExpiresAt: undefined,
          receivedAt: args.now,
        });
      }
    }
    await ctx.scheduler.runAfter(0, internal.delivery.recompute, { userId: args.userId });
    return { ok: true };
  },
});

export const revokePublisherKeys = internalMutation({
  args: { userId: v.string(), publisherId: v.string(), now: v.number() },
  returns: v.object({ ok: v.boolean() }),
  handler: async (ctx, args) => {
    const publisher = await ctx.db.query("publishers")
      .withIndex("by_version_and_owner_user_id_and_publisher_id", (query) =>
        query.eq("version", 2).eq("ownerUserId", args.userId).eq("publisherId", args.publisherId),
      ).unique();
    if (!publisher) return { ok: false };
    if (publisher.enabled) {
      await ctx.db.patch(publisher._id, { enabled: false, keysRevokedAt: args.now, updatedAt: args.now });
      await ctx.scheduler.runAfter(0, internal.subscriptions.recomputeRevokedPublisher, {
        userId: args.userId, publisherId: args.publisherId, cursor: null,
      });
    }
    return { ok: true };
  },
});


export const recomputeRevokedPublisher = internalMutation({
  args: { userId: v.string(), publisherId: v.string(), cursor: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const page = await ctx.db.query("publisherGrants")
      .withIndex("by_publisher_owner_user_id_and_publisher_id_and_profile_id", (query) =>
        query.eq("publisherOwnerUserId", args.userId).eq("publisherId", args.publisherId),
      ).paginate({ cursor: args.cursor, numItems: 100 });
    for (const grant of page.page) {
      await ctx.scheduler.runAfter(0, internal.delivery.recompute, { userId: grant.userId });
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.subscriptions.recomputeRevokedPublisher, {
        ...args, cursor: page.continueCursor,
      });
    }
    return null;
  },
});
