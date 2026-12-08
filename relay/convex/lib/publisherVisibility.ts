import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { grantForScope } from "./publisherScopes";

export function findPublisher(ctx: QueryCtx, ownerUserId: string, publisherId: string) {
  return ctx.db.query("publishers")
    .withIndex("by_version_and_owner_user_id_and_publisher_id", (query) =>
      query.eq("version", 2).eq("ownerUserId", ownerUserId).eq("publisherId", publisherId),
    ).unique();
}

export async function publisherForGrant(ctx: QueryCtx, grant: Doc<"publisherGrants">) {
  if (grant.retiredAt !== undefined) return null;
  return findPublisher(ctx, grant.publisherOwnerUserId, grant.publisherId);
}

export function isPublisherStateVisible(publisher: Doc<"publishers"> | null, receivedAt: number): boolean {
  return publisher?.enabled !== false && receivedAt > (publisher?.keysRevokedAt ?? -1);
}

export async function visiblePublisherStates<T extends { publisherId: string; receivedAt: number; scopeId?: string }>(
  ctx: QueryCtx, userId: string, states: T[],
): Promise<T[]> {
  const key = ({ publisherId, scopeId }: T) => JSON.stringify([publisherId, scopeId]);
  const scopes = new Map(states.map((state) => [key(state), state]));
  const audiences = new Map(await Promise.all([...scopes].map(async ([id, scope]) => {
    const grant = await grantForScope(ctx, userId, scope);
    return [id, { retired: grant?.retiredAt !== undefined, publisher: grant ? await publisherForGrant(ctx, grant) : null }] as const;
  })));
  return states.filter((state) => {
    const audience = audiences.get(key(state));
    if (audience?.retired) return false;
    const publisher = audience?.publisher ?? null;
    return (state.scopeId === undefined || publisher !== null) && isPublisherStateVisible(publisher, state.receivedAt);
  });
}
