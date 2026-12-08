import type { Infer } from "convex/values";
import type {
  activityModeValidator,
  activityToolValidator,
  agentNotifyValidator,
  aggregateRowValidator,
  aggregateValidator,
  apsEnvironmentValidator,
  preferencesValidator,
  sessionStateInputValidator,
  sessionStateValidator,
  turnOriginValidator,
} from "./validators";

export const sessionPhases = [
  "starting",
  "running",
  "waiting_for_approval",
  "waiting_for_input",
  "completed",
  "failed",
  "cancelled",
  "stale",
] as const;

export type SessionPhase = (typeof sessionPhases)[number];
export type ActivityMode = Infer<typeof activityModeValidator>;
export type ApsEnvironment = Infer<typeof apsEnvironmentValidator>;
// TAL-873: who started a published turn; a publisher that omits it started every turn for the user.
export type TurnOrigin = Infer<typeof turnOriginValidator>;
export type SessionState = Infer<typeof sessionStateValidator>;
export type ActivityTool = Infer<typeof activityToolValidator>;
export type AgentNotify = Infer<typeof agentNotifyValidator>;
export type PublishedSessionState = Infer<typeof sessionStateInputValidator>;
export type AggregateRow = Infer<typeof aggregateRowValidator>;
export type ActivityAggregate = Infer<typeof aggregateValidator>;
export type NotificationPreferences = Infer<typeof preferencesValidator>;

export interface ActivityAlert {
  title: string;
  // A keyed body is formatted by iOS using the App's Localizable strings.
  body: string | { key: string; args: string[] };
  // Time Sensitive alerts break through Focus. Any alert with a level arrives as a standalone notification wherever the
  // device can receive one, never only on a Live Activity.
  interruptionLevel?: "time-sensitive" | "active";
  // TAL-1966: where the notification opens when it is not the session's own deep link.
  deepLink?: string;
  // TAL-1970: the agent notice this alert announces; it is queued once per notice and device.
  agentNotifyId?: string;
  // TAL-1469: the App's notification category whose banner actions answer the request the alert names by its queue head
  // (`headId`): Deny for an approval (the alert never shows what it runs, so it offers no Allow), Reply for a question.
  category?: "talaria.approval" | "talaria.input";
  headId?: string;
}

export const defaultNotificationPreferences: NotificationPreferences = {
  liveActivitiesEnabled: true,
  notificationsEnabled: false,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};

export function isSessionPhase(value: unknown): value is SessionPhase {
  return typeof value === "string" && sessionPhases.includes(value as SessionPhase);
}

export function isTerminalPhase(phase: SessionPhase): boolean {
  return phase === "completed" || phase === "failed" || phase === "cancelled";
}

export function activityPhase(state: { phase: SessionPhase; activityPhase?: SessionPhase; activityExpiresAt?: number }, now = Date.now()): SessionPhase {
  const phase = state.activityPhase ?? state.phase;
  return state.activityExpiresAt !== undefined && state.activityExpiresAt <= now && !isTerminalPhase(phase) ? "stale" : phase;
}

/** Current activity survives a completed or acknowledged foreground turn; retained history stays separate. */
export function isCurrentActivityState(state: SessionState & { runKey?: string }): boolean {
  return !state.deleted && (!isTerminalPhase(activityPhase(state)) || activityPhase(state) !== state.phase || state.runKey === undefined);
}
