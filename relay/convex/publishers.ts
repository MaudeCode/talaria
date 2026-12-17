import { v, type Infer } from "convex/values";

import { recordCompletion, retainedStates } from "./completions";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { findPublisher, visiblePublisherStates } from "./lib/publisherVisibility";
import { deviceRelaySession, scopedState, scopedStates, sessionScopes } from "./lib/publisherScopes";
import { activityPhase, isCurrentActivityState, isTerminalPhase, type SessionPhase } from "./lib/model";
import {
  pickFields,
  sessionStateContentValidator,
  sessionStateInputValidator,
  storedSessionStateValidator,
} from "./lib/validators";

const publisherRequestArgs = {
  publisherOwnerUserId: v.string(),
  publisherId: v.string(),
  profileId: v.string(),
  keyId: v.string(),
  nonce: v.string(),
  nonceExpiresAt: v.number(),
  receivedAt: v.number(),
};

const acceptResultValidator = v.object({
  status: v.union(
    v.literal("accepted"),
    v.literal("duplicate"),
    v.literal("stale"),
    v.literal("replay"),
    v.literal("unauthorized"),
  ),
});

function expiryForPhase(phase: SessionPhase, now: number) {
  if (isTerminalPhase(phase)) {
    const terminalExpiresAt = now + 15 * 60 * 1_000;
    return { expiresAt: terminalExpiresAt, terminalExpiresAt };
  }
  return { expiresAt: now + 3 * 60 * 1_000 };
}

function expiryForState(
  current: Doc<"sessionStates"> | null | undefined,
  next: { phase: SessionPhase; activityPhase?: SessionPhase; streamId?: string },
  now: number,
) {
  if (next.activityPhase !== undefined && !isTerminalPhase(next.activityPhase)) {
    return { expiresAt: now + 24 * 60 * 60_000, activityExpiresAt: now + 3 * 60_000 };
  }
  if (
    current &&
    !current.deleted &&
    isTerminalPhase(activityPhase(current)) &&
    activityPhase(current) === activityPhase(next) &&
    next.streamId !== undefined &&
    next.streamId === current.streamId &&
    current.terminalExpiresAt !== undefined
  ) {
    return { expiresAt: current.expiresAt, terminalExpiresAt: current.terminalExpiresAt };
  }
  return expiryForPhase(activityPhase(next), now);
}

// Ineligibility belongs to the phase transition that carried it, so same-phase updates of the same run inherit it
// until the phase changes. A new stream is a new run and starts from its own value, and so does a new prompt head.
function alertEligibleForState(
  current: Doc<"sessionStates"> | null | undefined,
  next: { phase: SessionPhase; activityPhase?: SessionPhase; streamId?: string; alertEligible?: boolean; approvalHeadId?: string; inputHeadId?: string; decisionReviewId?: string },
): boolean | undefined {
  return current && !current.deleted && activityPhase(current) === activityPhase(next) && current.streamId === next.streamId
    && !promptHeadChanged(current, next) && !decisionReviewChanged(current, next) && current.alertEligible === false ? false : next.alertEligible;
}

function sameRun(current: Doc<"sessionStates"> | null | undefined, next: { streamId?: string }): current is Doc<"sessionStates"> {
  return !!current && !current.deleted && current.streamId === next.streamId;
}

// The run's latest visible approval head. It survives the run's other phases, so a head the relay already saw never
// alerts again; a publisher without approval heads leaves it unset and keeps phase-only alerts.
function approvalHeadFor(current: Doc<"sessionStates"> | null | undefined, next: { streamId?: string; approvalHeadId?: string }) {
  return next.approvalHeadId ?? (sameRun(current, next) ? current.approvalHeadId : undefined);
}

// Remember the last question separately from the current actionable head carried by the publisher.
function lastInputHead(current: Doc<"sessionStates"> | null | undefined) {
  return current?.inputHeadId ?? current?.lastInputHeadId;
}

function previousPromptHeads(current: Doc<"sessionStates"> | null | undefined, next: { streamId?: string }) {
  const previous = sameRun(current, next) ? current : undefined;
  return { previousApprovalHeadId: previous?.approvalHeadId, previousInputHeadId: lastInputHead(previous) };
}

function promptHeadChanged(current: Doc<"sessionStates"> | null | undefined, next: { approvalHeadId?: string; inputHeadId?: string }): boolean {
  return (next.approvalHeadId !== undefined && next.approvalHeadId !== current?.approvalHeadId)
    || (next.inputHeadId !== undefined && next.inputHeadId !== lastInputHead(current));
}

// TAL-1966: the decision review a session held, across runs; a review it did not hold is a transition of its own.
function previousDecisionReviewFor(current: Doc<"sessionStates"> | null | undefined): string | undefined {
  return current && !current.deleted ? current.decisionReviewId : undefined;
}

function decisionReviewChanged(current: Doc<"sessionStates"> | null | undefined, next: { decisionReviewId?: string }): boolean {
  return next.decisionReviewId !== undefined && next.decisionReviewId !== previousDecisionReviewFor(current);
}

// TAL-1970: the agent notices a session held, across runs; a notice it did not hold is a transition of its own.
function previousAgentNoticesFor(current: Doc<"sessionStates"> | null | undefined): string[] | undefined {
  return current && !current.deleted ? current.agentNotices?.map((notice) => notice.id) : undefined;
}

function agentNoticesChanged(current: Doc<"sessionStates"> | null | undefined, next: { agentNotices?: { id: string }[] }): boolean {
  const previous = previousAgentNoticesFor(current);
  return (next.agentNotices ?? []).some((notice) => !previous?.includes(notice.id));
}

// The phase a delivery transition starts from. A first publication, a re-created session, or a new run that begins in
// the same phase has none: it never alerts, but it still carries eligibility to delivery.
function previousPhaseFor(current: Doc<"sessionStates"> | null | undefined, next: { phase: SessionPhase; activityPhase?: SessionPhase; streamId?: string }): SessionPhase | undefined {
  if (!current || current.deleted) return undefined;
  return activityPhase(current) === activityPhase(next) && current.streamId !== next.streamId ? undefined : activityPhase(current);
}

function stateRunKey(current: Doc<"sessionStates"> | null | undefined, next: { streamId?: string; phase: SessionPhase; eventId: string }): string {
  return next.streamId ?? (current && !(isTerminalPhase(current.phase) && !isTerminalPhase(next.phase))
    ? current.runKey : next.eventId);
}

export function publisherKeyRevokedAt(
  publisher: Doc<"publishers">,
  key: Doc<"publisherKeys">,
): number | undefined {
  const cutoff = publisher.keysRevokedAt;
  return key.revokedAt ?? (cutoff !== undefined && key.createdAt <= cutoff ? cutoff : undefined);
}

export async function authorizePublisherMutation(
  ctx: MutationCtx,
  args: {
    publisherOwnerUserId: string;
    publisherId: string;
    keyId: string;
    nonce: string;
    nonceExpiresAt: number;
    receivedAt: number;
  },
): Promise<{ label: string } | null | "replay"> {
  const [publisher, key, nonce] = await Promise.all([
    findPublisher(ctx, args.publisherOwnerUserId, args.publisherId),
    ctx.db.query("publisherKeys")
      .withIndex("by_key_id", (query) =>
        query.eq("keyId", args.keyId),
      ).unique(),
    ctx.db.query("publisherNonces")
      .withIndex("by_version_and_owner_user_id_and_publisher_id_and_nonce", (query) =>
        query.eq("version", 2).eq("ownerUserId", args.publisherOwnerUserId)
          .eq("publisherId", args.publisherId).eq("nonce", args.nonce),
      ).unique(),
  ]);
  if (
    !publisher?.enabled
    || !key
    || key.ownerUserId !== args.publisherOwnerUserId
    || key.publisherId !== args.publisherId
    || publisherKeyRevokedAt(publisher, key) !== undefined
  ) {
    return null;
  }
  if (nonce) return "replay";
  if (key.activatedAt === undefined) {
    const keys = await ctx.db.query("publisherKeys")
      .withIndex("by_owner_origin_revocation_and_creation", (query) =>
        query.eq("ownerUserId", args.publisherOwnerUserId).eq("publisherId", args.publisherId)
          .eq("revokedAt", undefined).gt("createdAt", publisher.keysRevokedAt ?? -1),
      ).take(500);
    await ctx.db.patch(key._id, { activatedAt: args.receivedAt });
    for (const candidate of keys) {
      if (candidate._id !== key._id) await ctx.db.patch(candidate._id, { revokedAt: args.receivedAt });
    }
  }
  await ctx.db.insert("publisherNonces", {
    version: 2,
    ownerUserId: args.publisherOwnerUserId,
    publisherId: args.publisherId,
    nonce: args.nonce,
    expiresAt: args.nonceExpiresAt,
    createdAt: args.receivedAt,
  });
  return { label: publisher.label };
}

export async function grantsForProfile(
  ctx: MutationCtx,
  publisherOwnerUserId: string,
  publisherId: string,
  profileId: string,
) {
  return await ctx.db.query("publisherGrants")
    .withIndex("by_publisher_profile_and_retirement", (query) =>
      query.eq("publisherOwnerUserId", publisherOwnerUserId)
        .eq("publisherId", publisherId).eq("profileId", profileId).eq("retiredAt", undefined),
    ).take(500);
}

/** Share the revoke path's bound; the indexed read and all writes share one transaction. */
async function statesForAdmission(ctx: MutationCtx, grant: Doc<"publisherGrants">, sessionIds: readonly string[]) {
  const states = await scopedStates(ctx, grant.userId, grant).take(501);
  const existing = new Set(states.map((state) => state.sessionId));
  if (states.length + sessionIds.filter((id) => !existing.has(id)).length > 500) {
    throw new Error("too_many_states");
  }
  return states;
}

export const acceptState = internalMutation({
  args: {
    ...publisherRequestArgs,
    sessionId: v.string(),
    eventId: v.string(),
    revision: v.number(),
    state: v.union(v.null(), sessionStateContentValidator),
  },
  returns: acceptResultValidator,
  handler: async (ctx, args) => {
    const authorization = await authorizePublisherMutation(ctx, args);
    if (authorization === null) return { status: "unauthorized" as const };
    if (authorization === "replay") return { status: "replay" as const };

    let accepted = false;
    let duplicate = false;
    for (const grant of await grantsForProfile(
      ctx,
      args.publisherOwnerUserId,
      args.publisherId,
      args.profileId,
    )) {
      const existing = await scopedState(ctx, grant.userId, { ...grant, sessionId: args.sessionId });
      if (existing?.eventId === args.eventId) {
        duplicate = true;
        continue;
      }
      if (existing && args.revision <= existing.revision) continue;
      if (!existing) {
        await statesForAdmission(ctx, grant, [args.sessionId]);
      }

      const previousPhase = args.state ? previousPhaseFor(existing, args.state) : existing?.deleted || !existing ? undefined : activityPhase(existing);
      const previousHeads = args.state ? previousPromptHeads(existing, args.state) : undefined;
      const next = args.state
        ? {
            deleted: false,
            version: 2,
            userId: grant.userId,
            profileId: args.profileId,
            scopeId: grant.scopeId,
            publisherId: args.publisherId,
            publisherLabel: authorization.label,
            eventId: args.eventId,
            revision: args.revision,
            ...args.state,
            alertEligible: alertEligibleForState(existing, args.state),
            approvalHeadId: approvalHeadFor(existing, args.state),
            lastInputHeadId: args.state.inputHeadId ?? previousHeads?.previousInputHeadId,
            runKey: stateRunKey(existing, { ...args.state, eventId: args.eventId }),
            ...expiryForState(existing, args.state, args.receivedAt),
            receivedAt: args.receivedAt,
          }
        : {
            deleted: true,
            version: 2,
            userId: grant.userId,
            profileId: args.profileId,
            scopeId: grant.scopeId,
            publisherId: args.publisherId,
            publisherLabel: authorization.label,
            sessionId: args.sessionId,
            eventId: args.eventId,
            runKey: args.eventId,
            revision: args.revision,
            title: existing?.title ?? "Session",
            phase: existing?.phase ?? ("stale" as const),
            updatedAt: args.receivedAt,
            deepLink: existing?.deepLink ?? "/",
            expiresAt: args.receivedAt,
            receivedAt: args.receivedAt,
          };
      if (args.state) await recordCompletion(ctx, grant, next, stateRunKey(existing, { ...args.state, eventId: args.eventId }));
      if (existing) await ctx.db.replace(existing._id, next);
      else await ctx.db.insert("sessionStates", next);
      await ctx.scheduler.runAfter(0, internal.delivery.recompute, {
        userId: grant.userId,
        transitions: args.state
          ? [{
              publisherId: args.publisherId, sessionId: args.sessionId, previousPhase,
              ...previousHeads,
              previousDecisionReviewId: previousDecisionReviewFor(existing),
              previousAgentNotifyIds: previousAgentNoticesFor(existing),
              state: pickFields(storedSessionStateValidator, next),
            }]
          : previousPhase === undefined ? [] : [{ publisherId: args.publisherId, sessionId: args.sessionId, previousPhase }],
      });
      accepted = true;
    }
    return { status: accepted ? "accepted" as const : duplicate ? "duplicate" as const : "stale" as const };
  },
});

export const acceptSnapshot = internalMutation({
  args: {
    ...publisherRequestArgs,
    snapshotId: v.string(),
    states: v.array(sessionStateInputValidator),
  },
  returns: acceptResultValidator,
  handler: async (ctx, args) => {
    if (args.states.length > 500) throw new Error("snapshot_too_large");
    if (new Set(args.states.map((state) => state.sessionId)).size !== args.states.length) {
      throw new Error("duplicate_snapshot_session");
    }
    const authorization = await authorizePublisherMutation(ctx, args);
    if (authorization === null) return { status: "unauthorized" as const };
    if (authorization === "replay") return { status: "replay" as const };

    for (const grant of await grantsForProfile(
      ctx,
      args.publisherOwnerUserId,
      args.publisherId,
      args.profileId,
    )) {
      const existing = await statesForAdmission(ctx, grant, args.states.map((state) => state.sessionId));
      const bySessionId = new Map(existing.map((state) => [state.sessionId, state]));
      const transitions: {
        publisherId: string;
        sessionId: string;
        previousPhase?: SessionPhase;
        previousApprovalHeadId?: string;
        previousInputHeadId?: string;
        previousDecisionReviewId?: string;
        previousAgentNotifyIds?: string[];
        state: Infer<typeof storedSessionStateValidator>;
      }[] = [];
      for (const state of args.states) {
        const current = bySessionId.get(state.sessionId);
        if (current && state.revision < current.revision) continue;
        if (current && state.revision === current.revision) {
          await ctx.db.patch(current._id, {
            ...(isTerminalPhase(activityPhase(current)) ? {} : expiryForState(current, current, args.receivedAt)),
            receivedAt: args.receivedAt,
          });
          continue;
        }
        const previousHeads = previousPromptHeads(current, state);
        const next = {
          deleted: false,
          version: 2,
          userId: grant.userId,
          profileId: args.profileId,
          scopeId: grant.scopeId,
          publisherId: args.publisherId,
          publisherLabel: authorization.label,
          ...state,
          alertEligible: alertEligibleForState(current, state),
          approvalHeadId: approvalHeadFor(current, state),
          lastInputHeadId: state.inputHeadId ?? previousHeads.previousInputHeadId,
          runKey: stateRunKey(current, state),
          ...expiryForState(current, state, args.receivedAt),
          receivedAt: args.receivedAt,
        };
        // A newly suppressed same-phase update is also delivered as a (non-alerting) transition so delivery can
        // record the deferral and revalidate any queued alert for it. A new prompt head is a transition of its own.
        if (!current || activityPhase(current) !== activityPhase(state) || current.streamId !== state.streamId
          || promptHeadChanged(current, state) || decisionReviewChanged(current, state) || agentNoticesChanged(current, state)
          || (next.alertEligible === false && current.alertEligible !== false)) {
          transitions.push({
            publisherId: args.publisherId,
            sessionId: state.sessionId,
            previousPhase: previousPhaseFor(current, state),
            ...previousHeads,
            previousDecisionReviewId: previousDecisionReviewFor(current),
            previousAgentNotifyIds: previousAgentNoticesFor(current),
            state: pickFields(storedSessionStateValidator, next),
          });
        }
        await recordCompletion(ctx, grant, next, next.runKey);
        if (current) await ctx.db.replace(current._id, next);
        else await ctx.db.insert("sessionStates", next);
      }
      await ctx.scheduler.runAfter(0, internal.delivery.recompute, { userId: grant.userId, transitions });
    }
    return { status: "accepted" as const };
  },
});

const VIEWED_BATCH = 500;
/** One call's write bound; a larger viewed set continues in follow-up batches (TAL-3159). */
const VIEWED_CALL_LIMIT = 4_000;

/** Acknowledge up to `limit` of a grant's pending runs in a session that ended by `through`; returns how many. */
async function acknowledgeViewedGrant(
  ctx: MutationCtx, grant: Doc<"publisherGrants">, sessionId: string, through: number, limit: number,
): Promise<number> {
  let acknowledged = 0;
  // Each acknowledged row leaves the indexed range, so the next batch starts at the first one still pending.
  for (let size = Math.min(VIEWED_BATCH, limit); size > 0; size = Math.min(VIEWED_BATCH, limit - acknowledged)) {
    const batch = await ctx.db.query("completions")
      .withIndex("by_grant_id_and_session_id_and_acknowledged_and_updated_at", (query) =>
        query.eq("grantId", grant._id).eq("row.sessionId", sessionId).eq("acknowledged", false).lte("row.updatedAt", through))
      .take(size);
    for (const completion of batch) await ctx.db.patch(completion._id, { acknowledged: true });
    acknowledged += batch.length;
    if (batch.length < size) break;
  }
  if (acknowledged > 0) await ctx.scheduler.runAfter(0, internal.delivery.recompute, { userId: grant.userId });
  if (acknowledged === limit) {
    await ctx.scheduler.runAfter(0, internal.publishers.continueViewedAcknowledgement, { grantId: grant._id, sessionId, through });
  }
  return acknowledged;
}

export const acknowledgeViewedSession = internalMutation({
  args: { ...publisherRequestArgs, sessionId: v.string(), through: v.number() },
  returns: v.object({
    status: v.union(v.literal("accepted"), v.literal("replay"), v.literal("unauthorized")),
    acknowledged: v.number(),
  }),
  handler: async (ctx, args) => {
    const authorization = await authorizePublisherMutation(ctx, args);
    if (authorization === null) return { status: "unauthorized" as const, acknowledged: 0 };
    if (authorization === "replay") return { status: "replay" as const, acknowledged: 0 };
    // `through` and each row's `updatedAt` share the publisher's clock, so relay time never bounds them.
    let acknowledged = 0;
    for (const grant of await grantsForProfile(ctx, args.publisherOwnerUserId, args.publisherId, args.profileId)) {
      acknowledged += await acknowledgeViewedGrant(ctx, grant, args.sessionId, args.through, VIEWED_CALL_LIMIT - acknowledged);
    }
    return { status: "accepted" as const, acknowledged };
  },
});

export const continueViewedAcknowledgement = internalMutation({
  args: { grantId: v.id("publisherGrants"), sessionId: v.string(), through: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const grant = await ctx.db.get(args.grantId);
    if (grant && grant.retiredAt === undefined) await acknowledgeViewedGrant(ctx, grant, args.sessionId, args.through, VIEWED_CALL_LIMIT);
    return null;
  },
});

// The event is authorized only for a profile this publisher has enrolled; delivery is not implemented yet.
export const acceptSessionStarted = internalMutation({
  args: { ...publisherRequestArgs, sessionId: v.string(), eventId: v.string(), startedAt: v.number() },
  returns: acceptResultValidator,
  handler: async (ctx, args) => {
    const authorization = await authorizePublisherMutation(ctx, args);
    if (authorization === null) return { status: "unauthorized" as const };
    if (authorization === "replay") return { status: "replay" as const };
    const grants = await grantsForProfile(ctx, args.publisherOwnerUserId, args.publisherId, args.profileId);
    if (grants.length === 0) return { status: "unauthorized" as const };
    // TAL-232: delivery runs in its own transaction, so a push it cannot queue never refuses the event.
    await ctx.scheduler.runAfter(0, internal.delivery.enqueueSessionStarted, {
      publisherOwnerUserId: args.publisherOwnerUserId,
      publisherId: args.publisherId,
      profileId: args.profileId,
      sessionId: args.sessionId,
      eventId: args.eventId,
    });
    return { status: "accepted" as const };
  },
});

// TAL-2665: a server-level notice (an update is available), delivered to the owner's opted-in devices.
export const acceptServerNotice = internalMutation({
  args: { ...publisherRequestArgs, noticeId: v.string(), title: v.string(), body: v.string(), deepLink: v.string() },
  returns: acceptResultValidator,
  handler: async (ctx, args) => {
    const authorization = await authorizePublisherMutation(ctx, args);
    if (authorization === null) return { status: "unauthorized" as const };
    if (authorization === "replay") return { status: "replay" as const };
    const grants = await grantsForProfile(ctx, args.publisherOwnerUserId, args.publisherId, args.profileId);
    if (grants.length === 0) return { status: "unauthorized" as const };
    // Delivery runs in its own transaction, so a push it cannot queue never refuses the notice.
    await ctx.scheduler.runAfter(0, internal.delivery.enqueueServerNotice, {
      publisherOwnerUserId: args.publisherOwnerUserId,
      publisherId: args.publisherId,
      profileId: args.profileId,
      noticeId: args.noticeId,
      receivedAt: args.receivedAt,
      title: args.title,
      body: args.body,
      deepLink: args.deepLink,
    });
    return { status: "accepted" as const };
  },
});

export const listCurrentStates = internalQuery({
  args: { userId: v.string(), now: v.number(), deviceId: v.optional(v.string()), relaySessionId: v.optional(v.string()) },
  returns: v.array(storedSessionStateValidator),
  handler: async (ctx, args) => {
    const states = await ctx.db.query("sessionStates")
      .withIndex("by_version_and_user_id_and_expires_at", (query) =>
        query.eq("version", 2).eq("userId", args.userId).gt("expiresAt", args.now),
      ).take(500);
    const [visible, retained, sessionId] = await Promise.all([
      visiblePublisherStates(ctx, args.userId, states.filter(isCurrentActivityState)),
      retainedStates(ctx, args.userId),
      deviceRelaySession(ctx, args.userId, args.deviceId, args.relaySessionId),
    ]);
    const candidates = [...visible.map((state) => pickFields(storedSessionStateValidator, state)), ...retained.map((state) => ({ ...state, deleted: false, receivedAt: state.updatedAt }))];
    const allows = await sessionScopes(ctx, args.userId, candidates);
    return candidates.filter((state) => allows(state, sessionId));
  },
});
