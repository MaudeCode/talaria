import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { grantForScope } from "./publisherScopes";

export function publisherForGrant(ctx: QueryCtx, grant: Doc<"publisherGrants">) {
  return ctx.db.query("publishers")
    .withIndex("by_version_and_owner_user_id_and_publisher_id", (query) =>
      query.eq("version", 2).eq("ownerUserId", grant.publisherOwnerUserId).eq("publisherId", grant.publisherId),
    ).unique();
}

export function isPublisherStateVisible(publisher: Doc<"publishers"> | null, receivedAt: number): boolean {
  return publisher?.enabled !== false && receivedAt > (publisher?.keysRevokedAt ?? -1);
}

export async function visiblePublisherStates<T extends { publisherId: string; receivedAt: number; scopeId?: string }>(
  ctx: QueryCtx, userId: string, states: T[],
): Promise<T[]> {
  const key = ({ publisherId, scopeId }: T) => JSON.stringify([publisherId, scopeId]);
  const scopes = new Map(states.map((state) => [key(state), state]));
  const publishers = new Map(await Promise.all([...scopes].map(async ([id, scope]) => {
    const grant = await grantForScope(ctx, userId, scope);
    return [id, grant ? await publisherForGrant(ctx, grant) : null] as const;
  })));
  return states.filter((state) => {
    const publisher = publishers.get(key(state)) ?? null;
    return (state.scopeId === undefined || publisher !== null) && isPublisherStateVisible(publisher, state.receivedAt);
  });
}
