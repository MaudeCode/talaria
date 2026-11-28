import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

type ReadCtx = QueryCtx | MutationCtx;
type Grant = Doc<"publisherGrants">;
type Scope = { publisherId: string; scopeId?: string };

export function grantForScope(ctx: ReadCtx, userId: string, { publisherId, scopeId }: Scope) {
  return ctx.db.query("publisherGrants")
    .withIndex("by_user_id_and_publisher_id_and_scope_id", (q) =>
      q.eq("userId", userId).eq("publisherId", publisherId).eq("scopeId", scopeId))
    .unique();
}

export function grantAllowsSession(grant: Grant, sessionId: string | undefined): boolean {
  return grant.retiredAt === undefined &&
    (grant.scopeId === undefined || (sessionId !== undefined && grant.relaySessionIds?.includes(sessionId) === true));
}

export async function sessionScopes(ctx: ReadCtx, userId: string, states: readonly Scope[]) {
  const key = ({ publisherId, scopeId }: Scope) => JSON.stringify([publisherId, scopeId]);
  const scopes = new Map(states.filter((state) => state.scopeId !== undefined).map((state) => [key(state), state]));
  const scoped = new Map(await Promise.all([...scopes].map(async ([id, scope]) =>
    [id, await grantForScope(ctx, userId, scope)] as const)));
  return (state: Scope, sessionId: string | undefined): boolean => {
    if (state.scopeId === undefined) return true;
    const grant = scoped.get(key(state));
    return !!grant && grantAllowsSession(grant, sessionId);
  };
}

export async function removeGrantSession(ctx: MutationCtx, grant: Grant, sessionId: string, now: number) {
  if (!grant.scopeId || !grant.relaySessionIds?.includes(sessionId)) return;
  const remaining = grant.relaySessionIds.filter((id) => id !== sessionId);
  if (remaining.length) await ctx.db.patch(grant._id, { relaySessionIds: remaining, updatedAt: now });
  else await ctx.db.delete(grant._id);
}

export function scopedStates(ctx: ReadCtx, userId: string, { publisherId, scopeId }: Scope) {
  return ctx.db.query("sessionStates")
    .withIndex("by_version_user_publisher_scope_session", (q) =>
      q.eq("version", 2).eq("userId", userId).eq("publisherId", publisherId).eq("scopeId", scopeId));
}

export function scopedState(ctx: ReadCtx, userId: string, { publisherId, scopeId, sessionId }: Scope & { sessionId: string }) {
  return ctx.db.query("sessionStates")
    .withIndex("by_version_user_publisher_scope_session", (q) =>
      q.eq("version", 2).eq("userId", userId).eq("publisherId", publisherId).eq("scopeId", scopeId).eq("sessionId", sessionId))
    .unique();
}

export async function deviceRelaySession(ctx: ReadCtx, userId: string, deviceId?: string, sessionId?: string) {
  if (!deviceId || !sessionId) return undefined;
  const device = await ctx.db.query("devices")
    .withIndex("by_user_id_and_device_id", (q) => q.eq("userId", userId).eq("deviceId", deviceId)).unique();
  return device?.sessionId === sessionId && device.revokedAt === undefined && (device.sessionExpiresAt ?? 0) > Date.now()
    ? sessionId : undefined;
}
