import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

export function findDevice(ctx: QueryCtx, userId: string, deviceId: string) {
  return ctx.db.query("devices")
    .withIndex("by_user_id_and_device_id", (query) => query.eq("userId", userId).eq("deviceId", deviceId))
    .unique();
}

/** The registration, unless it is missing or revoked. */
export async function activeDevice(ctx: QueryCtx, userId: string, deviceId: string) {
  const device = await findDevice(ctx, userId, deviceId);
  return device && device.revokedAt === undefined ? device : null;
}

/** Not revoked, and its Relay session (when it has one) has not expired. */
export function isSignedIn(device: Doc<"devices">, now: number): boolean {
  return device.revokedAt === undefined && (device.sessionExpiresAt === undefined || device.sessionExpiresAt > now);
}

/** The Relay user, unless it is missing or disabled. */
export async function activeUser(ctx: QueryCtx, userId: string) {
  const user = await ctx.db.query("relayUsers").withIndex("by_user_id", (query) => query.eq("userId", userId)).unique();
  return user && user.disabledAt === undefined ? user : null;
}

export function findActivity(ctx: QueryCtx, userId: string, deviceId: string, activityId: string) {
  return ctx.db.query("liveActivities")
    .withIndex("by_user_id_and_device_id_and_activity_id", (query) =>
      query.eq("userId", userId).eq("deviceId", deviceId).eq("activityId", activityId))
    .unique();
}
