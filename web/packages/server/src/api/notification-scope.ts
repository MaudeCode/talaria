import { activeProfileName, ensureTrustedAuthSession, sessionCanManageServer } from '../auth/gate.js'
import type { RequestContext } from '../http/context.js'
import { updateNotificationOwner, type UpdateNotificationScope } from '../tools/update-notifications.js'

export async function updateNotificationScope(ctx: RequestContext, tab?: string): Promise<UpdateNotificationScope> {
  const session = await ensureTrustedAuthSession(ctx)
  const profile = activeProfileName(ctx)
  return {
    owner: updateNotificationOwner(session),
    profile,
    serverOwner: await sessionCanManageServer(ctx, session),
    tab: tab ?? null,
    rootProfile: ctx.deps.isRootProfile(profile),
  }
}
