import { v } from "convex/values";

import { internal } from "./_generated/api";
import { internalMutation, internalQuery } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { grantForScope, removeGrantSession, scopedStates } from "./lib/publisherScopes";
import { authorizePublisherMutation, publisherKeyRevokedAt } from "./publishers";

/** Per Relay user, so one account cannot mint unbounded feedback budgets or registrations. */
const maxActivePublishers = 10;
const maxOpenInvitations = 5;
const scopeArgs = { deviceScoped: v.optional(v.literal(true)), ownerProfileId: v.optional(v.string()) };

async function liveSession(ctx: MutationCtx, userId: string, sessionId: string, now: number) {
  const session = await ctx.db.query("userSessions")
    .withIndex("by_user_id_and_session_id", (q) => q.eq("userId", userId).eq("sessionId", sessionId)).unique();
  return session !== null && session.revokedAt === undefined && session.expiresAt > now;
}

async function prepareDeviceEnrollment(
  ctx: MutationCtx, invitation: Doc<"publisherInvitations">, publisherOwnerUserId: string,
  { publisherId, profileId, ownerProfileId, now }: { publisherId: string; profileId: string; ownerProfileId?: string; now: number },
  legacyGrant: Doc<"publisherGrants"> | null,
) {
  const { userId, relaySessionId } = invitation;
  if (!relaySessionId || !await liveSession(ctx, userId, relaySessionId, now)) return null;
  const scopes = new Set([profileId, ...(ownerProfileId ? [ownerProfileId] : [])]);
  const grants = await ctx.db.query("publisherGrants")
    .withIndex("by_user_id_and_publisher_id_and_scope_id", (q) =>
      q.eq("userId", userId).eq("publisherId", publisherId).gt("scopeId", undefined)).take(501);
  const membersByScope = new Map<string, string[]>();
  for (const grant of grants) {
    if (!grant.scopeId || !scopes.has(grant.scopeId)) continue;
    if (grant.publisherOwnerUserId !== publisherOwnerUserId) return null;
    let members = (grant.relaySessionIds ?? []).filter((id) => id !== relaySessionId);
    if (members.length >= 100) {
      const active = await Promise.all(members.map((id) => liveSession(ctx, userId, id, now)));
      members = members.filter((_, index) => active[index]);
      if (members.length >= 100) return null;
    }
    membersByScope.set(grant.scopeId, members);
  }
  if (grants.length + scopes.size - membersByScope.size > 500) return null;
  return async () => {
    // Keep the retired grant as a fence for already stored states and queued delivery.
    if (legacyGrant && legacyGrant.retiredAt === undefined) {
      await ctx.db.patch(legacyGrant._id, { retiredAt: now, updatedAt: now });
    }
    for (const grant of grants) {
      const members = membersByScope.get(grant.scopeId!);
      if (members) {
        await ctx.db.patch(grant._id, { relaySessionIds: [...members, relaySessionId], updatedAt: now });
        scopes.delete(grant.scopeId!);
      } else await removeGrantSession(ctx, grant, relaySessionId, now);
    }
    for (const scopeId of scopes) {
      await ctx.db.insert("publisherGrants", {
        userId, publisherOwnerUserId, publisherId, profileId: scopeId, scopeId, relaySessionIds: [relaySessionId],
        createdAt: now, updatedAt: now,
      });
    }
    await ctx.scheduler.runAfter(0, internal.delivery.recompute, { userId });
  };
}

export const createPublisherInvitation = internalMutation({
  args: {
    userId: v.string(),
    relaySessionId: v.optional(v.string()),
    publisherId: v.string(),
    tokenHash: v.string(),
    expiresAt: v.number(),
    now: v.number(),
  },
  returns: v.union(
    v.object({ ok: v.literal(true) }),
    v.object({ ok: v.literal(false), reason: v.union(v.literal("unauthorized"), v.literal("too_many_invitations")) }),
  ),
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("relayUsers")
      .withIndex("by_user_id", (query) => query.eq("userId", args.userId))
      .unique();
    if (!user || user.disabledAt !== undefined) return { ok: false as const, reason: "unauthorized" as const };
    // ponytail: reads the user's invitations still inside their 10-minute window; the cap keeps that set small.
    const open = (await ctx.db.query("publisherInvitations")
      .withIndex("by_user_id_and_expires_at", (query) => query.eq("userId", args.userId).gt("expiresAt", args.now))
      .collect()).filter((invitation) => invitation.consumedAt === undefined);
    if (open.length >= maxOpenInvitations) return { ok: false as const, reason: "too_many_invitations" as const };
    await ctx.db.insert("publisherInvitations", {
      userId: args.userId,
      relaySessionId: args.relaySessionId,
      publisherId: args.publisherId,
      tokenHash: args.tokenHash,
      expiresAt: args.expiresAt,
      createdAt: args.now,
    });
    return { ok: true as const };
  },
});

export const redeemPublisherInvitation = internalMutation({
  args: {
    ...scopeArgs,
    tokenHash: v.string(),
    publisherId: v.string(),
    profileId: v.string(),
    keyId: v.string(),
    label: v.string(),
    publicKey: v.string(),
    authorization: v.optional(v.object({
      publisherOwnerUserId: v.string(),
      keyId: v.string(),
      nonce: v.string(),
      nonceExpiresAt: v.number(),
      receivedAt: v.number(),
    })),
    now: v.number(),
  },
  returns: v.union(
    v.object({ ok: v.literal(false), reason: v.string() }),
    v.object({
      ok: v.literal(true),
      protocolVersion: v.literal(2),
      userId: v.string(),
      publisherId: v.string(),
      profileId: v.string(),
      profileIdPreserved: v.boolean(),
      keyId: v.string(),
      ...scopeArgs,
    }),
  ),
  handler: async (ctx, args) => {
    const invitation = await ctx.db
      .query("publisherInvitations")
      .withIndex("by_token_hash", (query) => query.eq("tokenHash", args.tokenHash))
      .unique();
    if (invitation?.publisherId !== args.publisherId) {
      return { ok: false as const, reason: "invalid_invitation" };
    }
    if (invitation.consumedAt !== undefined || invitation.expiresAt <= args.now) {
      return { ok: false as const, reason: "expired_invitation" };
    }
    const user = await ctx.db
      .query("relayUsers")
      .withIndex("by_user_id", (query) => query.eq("userId", invitation.userId))
      .unique();
    if (!user || user.disabledAt !== undefined) {
      return { ok: false as const, reason: "unauthorized" };
    }

    const [publisher, ownerGrant] = await Promise.all([
      ctx.db.query("publishers")
        .withIndex("by_version_and_owner_user_id_and_publisher_id", (query) =>
          query.eq("version", 2).eq("ownerUserId", invitation.userId).eq("publisherId", args.publisherId),
        ).unique(),
      grantForScope(ctx, invitation.userId, args),
    ]);
    if (publisher?.keysRevokedAt !== undefined && invitation.createdAt <= publisher.keysRevokedAt) {
      return { ok: false as const, reason: "invalid_invitation" };
    }
    // Only a registration that would turn on another origin counts; users already above the cap keep theirs.
    if (!publisher?.enabled) {
      const active = await ctx.db.query("publishers")
        .withIndex("by_version_and_owner_user_id_and_enabled", (query) =>
          query.eq("version", 2).eq("ownerUserId", invitation.userId).eq("enabled", true),
        ).take(maxActivePublishers);
      if (active.length >= maxActivePublishers) return { ok: false as const, reason: "too_many_publishers" };
    }
    const currentKey = await ctx.db.query("publisherKeys")
      .withIndex("by_owner_origin_revocation_and_creation", (query) =>
        query.eq("version", 2).eq("ownerUserId", invitation.userId).eq("publisherId", args.publisherId)
          .eq("revokedAt", undefined).gt("createdAt", publisher?.keysRevokedAt ?? -1),
      )
      .first();
    if (currentKey && args.authorization?.publisherOwnerUserId !== invitation.userId) {
      return { ok: false as const, reason: "publisher_already_registered" };
    }
    const enrollDevice = args.deviceScoped ? await prepareDeviceEnrollment(ctx, invitation, invitation.userId, args, ownerGrant) : null;
    if (args.deviceScoped && !enrollDevice) return { ok: false as const, reason: "invalid_device_enrollment" };
    const preservesGrant = !args.deviceScoped && ownerGrant?.retiredAt === undefined && ownerGrant?.publisherOwnerUserId === invitation.userId;
    const profileId = preservesGrant ? ownerGrant.profileId : args.profileId;
    const states = preservesGrant || args.deviceScoped ? [] : await scopedStates(ctx, invitation.userId, args).take(501);
    if (states.length > 500) return { ok: false as const, reason: "too_many_states" };
    if (currentKey && args.authorization) {
      const authorized = await authorizePublisherMutation(ctx, {
        ...args.authorization,
        publisherId: args.publisherId,
      });
      if (!authorized || authorized === "replay") {
        return { ok: false as const, reason: "publisher_already_registered" };
      }
    }
    if (publisher) {
      await ctx.db.patch(publisher._id, { label: args.label, enabled: true, updatedAt: args.now });
    } else {
      await ctx.db.insert("publishers", {
        version: 2,
        ownerUserId: invitation.userId,
        publisherId: args.publisherId,
        label: args.label,
        enabled: true,
        createdAt: args.now,
        updatedAt: args.now,
      });
    }
    await ctx.db.insert("publisherKeys", {
      version: 2,
      ownerUserId: invitation.userId,
      publisherId: args.publisherId,
      keyId: args.keyId,
      publicKey: args.publicKey,
      createdAt: args.now,
    });
    if (enrollDevice) await enrollDevice();
    else if (!preservesGrant) {
      for (const state of states) await ctx.db.delete(state._id);
      if (ownerGrant && ownerGrant.retiredAt === undefined) {
        await ctx.db.patch(ownerGrant._id, {
          publisherOwnerUserId: invitation.userId,
          profileId,
          updatedAt: args.now,
        });
      } else {
        if (ownerGrant) await ctx.db.delete(ownerGrant._id);
        await ctx.db.insert("publisherGrants", {
          userId: invitation.userId,
          publisherOwnerUserId: invitation.userId,
          publisherId: args.publisherId,
          profileId,
          createdAt: args.now,
          updatedAt: args.now,
        });
      }
    }
    await ctx.db.patch(invitation._id, { consumedAt: args.now });
    return {
      ok: true as const,
      protocolVersion: 2 as const,
      userId: invitation.userId,
      publisherId: args.publisherId,
      profileId,
      profileIdPreserved: preservesGrant,
      keyId: args.keyId,
      deviceScoped: args.deviceScoped,
      ownerProfileId: args.ownerProfileId,
    };
  },
});

export const redeemProfileInvitation = internalMutation({
  args: {
    ...scopeArgs,
    tokenHash: v.string(),
    publisherOwnerUserId: v.string(),
    publisherKeyId: v.optional(v.string()),
    publisherId: v.string(),
    profileId: v.string(),
    now: v.number(),
  },
  returns: v.union(
    v.object({ ok: v.literal(false), reason: v.string() }),
    v.object({
      ok: v.literal(true),
      protocolVersion: v.literal(2),
      userId: v.string(),
      publisherId: v.string(),
      profileId: v.string(),
      ...scopeArgs,
    }),
  ),
  handler: async (ctx, args) => {
    const invitation = await ctx.db
      .query("publisherInvitations")
      .withIndex("by_token_hash", (query) => query.eq("tokenHash", args.tokenHash))
      .unique();
    if (invitation?.publisherId !== args.publisherId) {
      return { ok: false as const, reason: "invalid_invitation" };
    }
    if (invitation.consumedAt !== undefined || invitation.expiresAt <= args.now) {
      return { ok: false as const, reason: "expired_invitation" };
    }
    const [user, publisher, grant] = await Promise.all([
      ctx.db
        .query("relayUsers")
        .withIndex("by_user_id", (query) => query.eq("userId", invitation.userId))
        .unique(),
      ctx.db
        .query("publishers")
        .withIndex("by_version_and_owner_user_id_and_publisher_id", (query) =>
          query.eq("version", 2).eq("ownerUserId", args.publisherOwnerUserId).eq("publisherId", args.publisherId),
        )
        .unique(),
      grantForScope(ctx, invitation.userId, args),
    ]);
    if (!user || user.disabledAt !== undefined) return { ok: false as const, reason: "unauthorized" };
    if (!publisher?.enabled) return { ok: false as const, reason: "publisher_not_registered" };
    const { publisherKeyId } = args;
    if (publisherKeyId !== undefined) {
      const key = await ctx.db.query("publisherKeys")
        .withIndex("by_version_and_key_id", (query) => query.eq("version", 2).eq("keyId", publisherKeyId))
        .unique();
      if (!key || key.ownerUserId !== args.publisherOwnerUserId || key.publisherId !== args.publisherId
        || publisherKeyRevokedAt(publisher, key) !== undefined) {
        return { ok: false as const, reason: "unauthorized" };
      }
    }

    if (args.deviceScoped) {
      const enrollDevice = await prepareDeviceEnrollment(ctx, invitation, args.publisherOwnerUserId, args, grant);
      if (!enrollDevice) return { ok: false as const, reason: "invalid_device_enrollment" };
      await enrollDevice();
    } else if (grant && grant.retiredAt === undefined) {
      if (
        grant.publisherOwnerUserId !== args.publisherOwnerUserId
        || grant.profileId !== args.profileId
      ) {
        const states = await scopedStates(ctx, invitation.userId, args).take(501);
        if (states.length > 500) throw new Error("too_many_states");
        for (const state of states) await ctx.db.delete(state._id);
      }
      await ctx.db.patch(grant._id, {
        publisherOwnerUserId: args.publisherOwnerUserId,
        profileId: args.profileId,
        updatedAt: args.now,
      });
    } else {
      const states = await scopedStates(ctx, invitation.userId, args).take(501);
      if (states.length > 500) return { ok: false as const, reason: "too_many_states" };
      for (const state of states) await ctx.db.delete(state._id);
      if (grant) await ctx.db.delete(grant._id);
      await ctx.db.insert("publisherGrants", {
        userId: invitation.userId,
        publisherOwnerUserId: args.publisherOwnerUserId,
        publisherId: args.publisherId,
        profileId: args.profileId,
        createdAt: args.now,
        updatedAt: args.now,
      });
    }
    await ctx.db.patch(invitation._id, { consumedAt: args.now });
    if (!args.deviceScoped) await ctx.scheduler.runAfter(0, internal.delivery.recompute, { userId: invitation.userId });
    return {
      ok: true as const,
      protocolVersion: 2 as const,
      userId: invitation.userId,
      publisherId: args.publisherId,
      profileId: args.profileId,
      deviceScoped: args.deviceScoped,
      ownerProfileId: args.ownerProfileId,
    };
  },
});

export const getPublisherKey = internalQuery({
  // Without `publisherId` the key names its own publisher; signed routes with no publisher in the path use that.
  args: { publisherId: v.optional(v.string()), keyId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      ownerUserId: v.string(),
      publisherId: v.string(),
      label: v.string(),
      enabled: v.boolean(),
      publicKey: v.string(),
      revokedAt: v.optional(v.number()),
    }),
  ),
  handler: async (ctx, args) => {
    const key = await ctx.db
      .query("publisherKeys")
      .withIndex("by_version_and_key_id", (query) => query.eq("version", 2).eq("keyId", args.keyId))
      .unique();
    if (!key?.ownerUserId || (args.publisherId !== undefined && key.publisherId !== args.publisherId)) return null;
    const publisher = await ctx.db
      .query("publishers")
      .withIndex("by_version_and_owner_user_id_and_publisher_id", (query) =>
        query.eq("version", 2).eq("ownerUserId", key.ownerUserId).eq("publisherId", key.publisherId),
      )
      .unique();
    if (!publisher?.ownerUserId) return null;
    return {
      ownerUserId: publisher.ownerUserId,
      publisherId: publisher.publisherId,
      label: publisher.label,
      enabled: publisher.enabled,
      publicKey: key.publicKey,
      revokedAt: publisherKeyRevokedAt(publisher, key),
    };
  },
});
