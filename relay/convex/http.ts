import { httpRouter } from "convex/server";

import { isReportFailureStage } from "../bridge/delivery-status";
import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import releaseInfo from "./releaseInfo.json";
import { countWaitingSessions, makeAggregate } from "./lib/aggregate";
import {
  appleIdentityKeyId,
  appleSigningKey,
  subjectHash,
  verifyAppleIdentityToken,
} from "./lib/appleIdentity";
import {
  base64UrlToBytes,
  randomToken,
  sha256,
  sha256Hex,
  verifyPublisherSignature,
} from "./lib/crypto";
import { attachmentLimits, matchesAttachmentType, maximumDiagnosticReportBytes, maximumFeedbackBytes, operatorAccess, parseFeedbackReport, splitFeedbackDiagnostics } from "./lib/feedback";
import {
  defaultNotificationPreferences,
  isSessionPhase,
  type ActivityMode,
  type ActivityTool,
  type ApsEnvironment,
  type NotificationPreferences,
  type AgentNotify,
  type PublishedSessionState,
} from "./lib/model";
import { apnsToken } from "./lib/validators";

const http = httpRouter();
const jsonHeaders = { "content-type": "application/json" };
const maximumBodyCharacters = 512 * 1_024;
let appleKeyCache: { keys: JsonWebKey[]; expiresAt: number } | undefined;

/** Convex puts the caller's address first in `x-forwarded-for`; callers without one share a budget. */
async function appleAuthClientKey(request: Request): Promise<string> {
  const address = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return `apple-auth-client:${address ? await sha256Hex(address) : "unknown"}`;
}

type HttpActionCtx = Parameters<Parameters<typeof httpAction>[0]>[0];

function parsedAppleKeys(value: string): JsonWebKey[] | null {
  try {
    const keys = JSON.parse(value) as unknown;
    if (!Array.isArray(keys)) return null;
    const rsa = keys.filter(
      (key): key is JsonWebKey =>
        typeof key === "object" && key !== null && (key as JsonWebKey).kty === "RSA",
    );
    return rsa.length > 0 ? rsa : null;
  } catch {
    return null;
  }
}

async function appleKeys(ctx: HttpActionCtx, now: number): Promise<JsonWebKey[] | null> {
  if (appleKeyCache && appleKeyCache.expiresAt > now) return appleKeyCache.keys;
  const claim = await ctx.runMutation(internal.auth.claimAppleJwks, { now });
  if (claim.status === "cached") {
    const keys = parsedAppleKeys(claim.keysJson);
    if (!keys) return null;
    appleKeyCache = { keys, expiresAt: claim.expiresAt };
    return keys;
  }
  if (claim.status === "wait") return null;
  const response = await fetch("https://appleid.apple.com/auth/keys");
  if (!response.ok) return null;
  const keySet = await response.json() as { keys?: unknown };
  if (!Array.isArray(keySet.keys)) return null;
  const keys = keySet.keys.filter(
    (key): key is JsonWebKey =>
      typeof key === "object" && key !== null && (key as JsonWebKey).kty === "RSA",
  );
  if (keys.length === 0) return null;
  const expiresAt = now + 60 * 60 * 1_000;
  await ctx.runMutation(internal.auth.saveAppleJwks, {
    keysJson: JSON.stringify(keys),
    expiresAt,
    now,
  });
  appleKeyCache = { keys, expiresAt };
  return keys;
}

// TAL-2214: the unauthenticated health check answers from this isolate's last healthy result for a minute.
// An unhealthy result is never reused, so a deployment that becomes ready reports it on the next poll.
const healthCacheMs = 60_000;
let healthCache: { body: unknown; expiresAt: number } | undefined;

http.route({
  path: "/v1/health",
  method: "GET",
  handler: httpAction(async (ctx) => {
    const now = Date.now();
    if (healthCache && healthCache.expiresAt > now) return json(200, healthCache.body);
    const [keys, apns, delivery] = await Promise.all([
      appleKeys(ctx, now),
      ctx.runAction(internal.apns.preflight, {}),
      ctx.runQuery(internal.delivery.healthSummary, { since: now - 24 * 60 * 60 * 1_000 }),
    ]);
    const authConfigured = (process.env.APPLE_SUBJECT_HASH_KEY?.trim().length ?? 0) >= 32;
    const audiences = (process.env.APPLE_CLIENT_IDS ?? "dev.kil.talaria,dev.kil.talaria.branch")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const ok = Boolean(keys?.some((key) => key.kty === "RSA" && key.alg === "RS256"))
      && authConfigured
      && audiences.length > 0
      && apns.ok;
    const body = {
      ok,
      release: releaseInfo,
      appleKeys: Boolean(keys?.length),
      appleAuth: authConfigured && audiences.length > 0,
      apns: apns.ok,
      recentPermanentDeliveryFailure: delivery.recentPermanentFailure,
    };
    healthCache = ok ? { body, expiresAt: now + healthCacheMs } : undefined;
    return json(ok ? 200 : 503, body);
  }),
});

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...jsonHeaders, ...headers } });
}

function mutationResponse(
  result: { ok: boolean; reason?: string },
  failureStatus: number,
  fallbackError: string,
): Response {
  return result.ok ? json(200, result) : json(failureStatus, { error: result.reason ?? fallbackError });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const text = await request.text();
    if (text.length > maximumBodyCharacters) return null;
    const value = JSON.parse(text) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function stringField(
  object: Record<string, unknown>,
  key: string,
  maximumLength: number,
): string | null {
  const value = object[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maximumLength ? trimmed : null;
}

function optionalStringField(
  object: Record<string, unknown>,
  key: string,
  maximumLength: number,
): string | undefined | null {
  if (!(key in object) || object[key] === null) return undefined;
  return stringField(object, key, maximumLength);
}

function optionalApnsTokenField(object: Record<string, unknown>, key: string): string | undefined | null {
  if (!(key in object) || object[key] === null) return undefined;
  return apnsToken(object[key]);
}

function numberField(object: Record<string, unknown>, key: string): number | null {
  const value = object[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function safePath(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("//") && value.length <= 512;
}

function canonicalHttpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function talariaBundleId(bundleId: string, environment: unknown): string | null {
  if (
    (bundleId === "dev.kil.talaria" || bundleId === "dev.kil.talaria.branch") &&
    (environment === "sandbox" || environment === "production")
  ) {
    return bundleId;
  }
  return null;
}

function bearer(request: Request): string | null {
  const value = request.headers.get("authorization") ?? "";
  return value.startsWith("Bearer ") ? value.slice(7).trim() || null : null;
}

function requestPath(request: Request): string {
  return new URL(request.url).pathname;
}

function pathParts(request: Request): string[] {
  try {
    return requestPath(request)
      .split("/")
      .filter(Boolean)
      .map((part) => decodeURIComponent(part));
  } catch {
    return [];
  }
}

function parsePreferences(value: unknown): NotificationPreferences | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(defaultNotificationPreferences) as (keyof NotificationPreferences)[];
  if (keys.some((key) => typeof value[key] !== "boolean")) return null;
  const optional = (["notificationSoundEnabled", "notifyOnBackground", "notifyOnUpdateAvailable"] as const)
    .filter((key) => value[key] !== undefined);
  if (optional.some((key) => typeof value[key] !== "boolean")) return null;
  return Object.fromEntries([...keys, ...optional].map((key) => [key, value[key]])) as unknown as NotificationPreferences;
}

async function authenticateUser(
  ctx: Parameters<Parameters<typeof httpAction>[0]>[0],
  request: Request,
): Promise<{ userId: string; sessionId: string; expiresAt: number } | null> {
  const credential = bearer(request);
  if (!credential) return null;
  return await ctx.runQuery(internal.auth.getSession, {
    tokenHash: await sha256(credential),
    now: Date.now(),
  });
}

async function authenticatePublisher(
  ctx: Parameters<Parameters<typeof httpAction>[0]>[0],
  request: Request,
  rawBody: string,
  publisherId: string | null,
): Promise<
  | {
      publisherOwnerUserId: string;
      publisherId: string;
      keyId: string;
      nonce: string;
      nonceExpiresAt: number;
      receivedAt: number;
    }
  | null
> {
  const keyId = request.headers.get("x-talaria-key-id")?.trim();
  const nonce = request.headers.get("x-talaria-nonce")?.trim();
  const timestamp = request.headers.get("x-talaria-timestamp")?.trim();
  const signature = request.headers.get("x-talaria-signature")?.trim();
  if (!keyId || !nonce || !timestamp || !signature || nonce.length > 128) return null;
  const timestampSeconds = Number(timestamp);
  const receivedAt = Date.now();
  if (!Number.isInteger(timestampSeconds) || Math.abs(receivedAt / 1_000 - timestampSeconds) > 5 * 60) {
    return null;
  }
  const key = await ctx.runQuery(internal.pairing.getPublisherKey, { publisherId: publisherId ?? undefined, keyId });
  if (!key?.enabled || key.revokedAt !== undefined) return null;
  try {
    const valid = await verifyPublisherSignature({
      publicKey: key.publicKey,
      signature,
      method: request.method,
      path: requestPath(request),
      timestamp,
      nonce,
      body: rawBody,
    });
    return valid
      ? {
          publisherOwnerUserId: key.ownerUserId,
          publisherId: key.publisherId,
          keyId,
          nonce,
          nonceExpiresAt: receivedAt + 10 * 60 * 1_000,
          receivedAt,
        }
      : null;
  } catch {
    return null;
  }
}

// An opaque publisher digest of the approval at the head of the session's queue; never the approval's content.
const approvalHeadPattern = /^[A-Za-z0-9_-]{1,64}$/;
// TAL-1966: a Talaria Web decision review id; its title is the review's own, at most 200 characters.
const decisionReviewPattern = /^dr_[0-9a-f]{8}$/;
// TAL-1970: a Talaria Web agent notice: its id, a title of 1 to 80 and a body of 1 to 300 characters, and its level. A
// state carries at most 10, each id once.
const agentNotifyPattern = /^an_[0-9a-f]{16}$/;

function parseAgentNotices(value: unknown): AgentNotify[] | null {
  if (!Array.isArray(value) || value.length > 10) return null;
  const notices = value.map(parseAgentNotify);
  if (notices.some((notice) => notice === null)) return null;
  const parsed = notices as AgentNotify[];
  return new Set(parsed.map((notice) => notice.id)).size === parsed.length ? parsed : null;
}

function parseAgentNotify(value: unknown): AgentNotify | null {
  if (!isRecord(value)) return null;
  const { id, title, body, level } = value;
  const text = (field: unknown, max: number): field is string => typeof field === "string" && field.length > 0 && field.length <= max;
  if (typeof id !== "string" || !agentNotifyPattern.test(id) || !text(title, 80) || !text(body, 300) || (level !== "info" && level !== "attention")) return null;
  return { id, title, body, level };
}

// TAL-2336: the call a Live Activity names. Its strings are display text the publisher redacted and capped at 64
// UTF-16 code units (`length`, as the Web contract counts them); kinds, verbs and outcome keys are lower-case words, so a newer publisher's value passes and the App reads an
// unknown one as it would in the transcript. Any other field is rejected.
const toolWordPattern = /^[a-z_]{1,32}$/;
const toolText = (value: unknown, min = 0): value is string => typeof value === "string" && value.length >= min && value.length <= 64;
const isToolWord = (value: unknown): value is string => typeof value === "string" && toolWordPattern.test(value);
const hasOnly = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));

function parseActivityTool(value: unknown): ActivityTool | null {
  if (!isRecord(value) || !hasOnly(value, ["kind", "target", "done", "failed", "verb", "app", "outcome"])) return null;
  const { kind, target, done, failed, verb, app, outcome } = value;
  if (!isToolWord(kind) || !toolText(target) || typeof done !== "boolean" || (failed !== undefined && failed !== true) || (verb !== undefined && !isToolWord(verb))) return null;
  if (app !== undefined && (!isRecord(app) || !hasOnly(app, ["name"]) || !toolText(app.name, 1))) return null;
  if (outcome !== undefined) {
    if (!isRecord(outcome) || !hasOnly(outcome, ["key", "tone", "count", "value"]) || !isToolWord(outcome.key)) return null;
    if (outcome.tone !== "neutral" && outcome.tone !== "error" && outcome.tone !== "attention") return null;
    if (outcome.count !== undefined && !Number.isSafeInteger(outcome.count)) return null;
    if (outcome.value !== undefined && !toolText(outcome.value)) return null;
  }
  return {
    kind, target, done,
    ...(failed ? { failed } : {}),
    ...(verb === undefined ? {} : { verb }),
    ...(isRecord(app) ? { app: { name: app.name as string } } : {}),
    ...(isRecord(outcome) ? { outcome: {
      key: outcome.key as string, tone: outcome.tone as "neutral" | "error" | "attention",
      ...(outcome.count === undefined ? {} : { count: outcome.count as number }),
      ...(outcome.value === undefined ? {} : { value: outcome.value as string }),
    } } : {}),
  };
}

// A non-negative integer: a count, or an instant in epoch milliseconds.
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
// TAL-1422: plan and worker counts the publisher bounds before they reach a Live Activity.
export const MAX_WORK_COUNT = 9_999;
const isWorkCount = (value: unknown): value is number => isCount(value) && value <= MAX_WORK_COUNT;

function parseState(
  value: unknown,
  envelope?: { eventId: string; revision: number },
): PublishedSessionState | null {
  if (!isRecord(value)) return null;
  const sessionId = stringField(value, "sessionId", 191);
  const streamId = optionalStringField(value, "streamId", 191);
  const eventId = stringField(value, "eventId", 191) ?? envelope?.eventId ?? null;
  const revision = numberField(value, "revision") ?? envelope?.revision ?? null;
  const title = stringField(value, "title", 120);
  const phase = value.phase;
  const activityPhase = value.activityPhase;
  const startedAt = numberField(value, "startedAt");
  const updatedAt = numberField(value, "updatedAt");
  const toolCount = value.toolCount;
  const activityAt = value.activityAt;
  const currentTool = value.currentTool === undefined ? undefined : parseActivityTool(value.currentTool);
  const planCompleted = value.planCompleted;
  const planTotal = value.planTotal;
  const workerCount = value.workerCount;
  const deepLink = stringField(value, "deepLink", 512);
  const origin = value.origin;
  const alertEligible = value.alertEligible;
  const approvalHeadId = value.approvalHeadId;
  const inputHeadId = value.inputHeadId;
  const decisionReviewId = value.decisionReviewId;
  const decisionReviewTitle = value.decisionReviewTitle;
  const agentNotices = value.agentNotices === undefined ? undefined : parseAgentNotices(value.agentNotices);
  if (
    agentNotices === null ||
    currentTool === null ||
    (origin !== undefined && origin !== "user" && origin !== "background") ||
    (alertEligible !== undefined && typeof alertEligible !== "boolean") ||
    (approvalHeadId !== undefined && (typeof approvalHeadId !== "string" || !approvalHeadPattern.test(approvalHeadId))) ||
    (inputHeadId !== undefined && (typeof inputHeadId !== "string" || !approvalHeadPattern.test(inputHeadId))) ||
    (decisionReviewId !== undefined && (typeof decisionReviewId !== "string" || !decisionReviewPattern.test(decisionReviewId))) ||
    (decisionReviewTitle !== undefined && (typeof decisionReviewTitle !== "string" || decisionReviewTitle.length > 200 || decisionReviewId === undefined)) ||
    !sessionId ||
    streamId === null ||
    !eventId ||
    revision === null ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !title ||
    !isSessionPhase(phase) ||
    (activityPhase !== undefined && !isSessionPhase(activityPhase)) ||
    startedAt === null || !Number.isSafeInteger(startedAt) || startedAt < 0 ||
    (toolCount !== undefined && !isCount(toolCount)) ||
    (activityAt !== undefined && !isCount(activityAt)) ||
    // A plan's two counts travel together, and none of it can be done beyond its total.
    (planCompleted === undefined) !== (planTotal === undefined) ||
    (planTotal !== undefined && (!isWorkCount(planTotal) || !isWorkCount(planCompleted) || planCompleted > planTotal)) ||
    (workerCount !== undefined && !isWorkCount(workerCount)) ||
    updatedAt === null ||
    !deepLink ||
    !safePath(deepLink)
  ) {
    return null;
  }
  return {
    sessionId,
    streamId,
    eventId,
    revision,
    title,
    phase,
    ...(isSessionPhase(activityPhase) ? { activityPhase } : {}),
    startedAt,
    updatedAt,
    ...(isCount(toolCount) ? { toolCount } : {}),
    ...(isCount(activityAt) ? { activityAt } : {}),
    ...(currentTool ? { currentTool } : {}),
    ...(isWorkCount(planTotal) && isWorkCount(planCompleted) ? { planCompleted, planTotal } : {}),
    ...(isWorkCount(workerCount) ? { workerCount } : {}),
    deepLink,
    ...(origin === undefined ? {} : { origin }),
    alertEligible,
    ...(approvalHeadId === undefined ? {} : { approvalHeadId }),
    ...(inputHeadId === undefined ? {} : { inputHeadId }),
    ...(decisionReviewId === undefined ? {} : { decisionReviewId, decisionReviewTitle: decisionReviewTitle ?? "" }),
    ...(agentNotices === undefined ? {} : { agentNotices }),
  };
}

const sessionStartedKeys = ["eventId", "profileId", "publisherId", "sessionId", "startedAt", "version"];

// Exactly the v1 fields, each bounded: an extra field is rejected rather than ignored.
function parseSessionStarted(value: Record<string, unknown>) {
  if (Object.keys(value).sort().join() !== sessionStartedKeys.join() || value.version !== 1) return null;
  const eventId = stringField(value, "eventId", 200);
  const publisherId = canonicalHttpOrigin(stringField(value, "publisherId", 191) ?? "");
  const profileId = stringField(value, "profileId", 128);
  const sessionId = stringField(value, "sessionId", 191);
  const startedAt = numberField(value, "startedAt");
  if (!eventId || !publisherId || !profileId || !sessionId || startedAt === null || !Number.isSafeInteger(startedAt) || startedAt < 0) {
    return null;
  }
  return { eventId, publisherId, profileId, sessionId, startedAt };
}

http.route({
  path: "/v1/auth/apple",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await readJson(request);
    if (!body) return json(400, { error: "invalid_json" });
    const identityToken = stringField(body, "identityToken", 16_384);
    const nonce = stringField(body, "nonce", 256);
    const subjectSecret = process.env.APPLE_SUBJECT_HASH_KEY?.trim();
    if (!identityToken || !nonce) return json(400, { error: "invalid_apple_credential" });
    if (!subjectSecret) return json(503, { error: "apple_auth_not_configured" });
    const keyId = appleIdentityKeyId(identityToken);
    if (!keyId) return json(401, { error: "invalid_apple_credential" });
    // Every attempt is unverified here, so it charges its client's budget; `acceptAppleSignIn`
    // charges the relay-wide budget only once the token verified.
    const attempt = await ctx.runMutation(internal.auth.consumeAppleAuthAttemptBudget, {
      key: await appleAuthClientKey(request),
      now: Date.now(),
    });
    if (!attempt.ok) return json(429, { error: "rate_limited" });

    try {
      const audiences = (process.env.APPLE_CLIENT_IDS ?? "dev.kil.talaria,dev.kil.talaria.branch")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      const now = Date.now();
      const keys = await appleKeys(ctx, now);
      if (!keys) return json(503, { error: "apple_keys_unavailable" });
      if (!appleSigningKey(keys, keyId)) return json(401, { error: "invalid_apple_credential" });
      const claims = await verifyAppleIdentityToken({
        token: identityToken,
        nonce,
        audiences,
        nowSeconds: Math.floor(now / 1_000),
        keys,
      });
      if (!claims) return json(401, { error: "invalid_apple_credential" });

      const sessionToken = randomToken(32);
      const sessionExpiresAt = now + 30 * 24 * 60 * 60 * 1_000;
      const result = await ctx.runMutation(internal.auth.acceptAppleSignIn, {
        appleSubjectHash: await subjectHash(subjectSecret, claims.sub),
        appleTokenHash: await sha256(identityToken),
        appleTokenExpiresAt: claims.exp * 1_000,
        userId: `usr_${randomToken(12)}`,
        sessionId: `ses_${randomToken(12)}`,
        sessionTokenHash: await sha256(sessionToken),
        sessionExpiresAt,
        now,
      });
      if (result.ok) return json(201, { userId: result.userId, sessionToken, expiresAt: sessionExpiresAt });
      return json(result.reason === "rate_limited" ? 429 : 409, { error: result.reason });
    } catch {
      return json(503, { error: "apple_auth_unavailable" });
    }
  }),
});

http.route({
  path: "/v1/pairings/publisher",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const auth = await authenticateUser(ctx, request);
    if (!auth) return json(401, { error: "unauthorized" });
    const body = await readJson(request);
    const publisherId = canonicalHttpOrigin(body ? stringField(body, "publisherId", 191) ?? "" : "");
    if (!publisherId) return json(400, { error: "invalid_pairing" });
    const token = randomToken(32);
    const now = Date.now();
    const expiresAt = now + 10 * 60 * 1_000;
    const result = await ctx.runMutation(internal.pairing.createPublisherInvitation, {
      userId: auth.userId,
      relaySessionId: auth.sessionId,
      publisherId,
      tokenHash: await sha256(token),
      expiresAt,
      now,
    });
    if (result.ok) return json(201, { invitation: token, expiresAt });
    return result.reason === "too_many_invitations" ? json(429, { error: result.reason }) : json(401, { error: "unauthorized" });
  }),
});

function pairingScopes(request: Request, body: Record<string, unknown>, profileId: string) {
  if (body.deviceScoped === undefined && body.ownerProfileId === undefined) {
    return new URL(request.url).pathname.endsWith("/redeem-device") ? null : {};
  }
  if (body.deviceScoped !== true) return null;
  if (body.ownerProfileId === undefined) return { deviceScoped: true as const };
  const ownerProfileId = stringField(body, "ownerProfileId", 128);
  return ownerProfileId && ownerProfileId !== profileId ? { deviceScoped: true as const, ownerProfileId } : null;
}

const redeemPublisher = {
  method: "POST" as const,
  handler: httpAction(async (ctx, request) => {
    const rawBody = await request.text();
    if (rawBody.length > maximumBodyCharacters) return json(413, { error: "body_too_large" });
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!isRecord(parsed)) throw new Error("invalid");
      body = parsed;
    } catch {
      return json(400, { error: "invalid_json" });
    }
    const invitation = stringField(body, "invitation", 256);
    const publisherId = canonicalHttpOrigin(stringField(body, "publisherId", 191) ?? "");
    const profileId = stringField(body, "profileId", 128);
    const label = stringField(body, "label", 80);
    const publicKey = stringField(body, "publicKey", 128);
    if (!invitation || !publisherId || !profileId || !label || !publicKey) {
      return json(400, { error: "invalid_pairing" });
    }
    const scopes = pairingScopes(request, body, profileId);
    if (!scopes) return json(400, { error: "invalid_pairing" });
    try {
      if (base64UrlToBytes(publicKey).byteLength !== 32) {
        return json(400, { error: "invalid_public_key" });
      }
    } catch {
      return json(400, { error: "invalid_public_key" });
    }
    const auth = await authenticatePublisher(ctx, request, rawBody, publisherId);
    const authorization = auth ? {
      publisherOwnerUserId: auth.publisherOwnerUserId,
      keyId: auth.keyId,
      nonce: auth.nonce,
      nonceExpiresAt: auth.nonceExpiresAt,
      receivedAt: auth.receivedAt,
    } : undefined;
    const result = await ctx.runMutation(internal.pairing.redeemPublisherInvitation, {
      ...scopes,
      tokenHash: await sha256(invitation),
      publisherId,
      profileId,
      keyId: `key_${randomToken(8)}`,
      label,
      publicKey,
      authorization,
      now: Date.now(),
    });
    return result.ok ? json(201, result) : json(400, { error: result.reason });
  }),
};
http.route({ path: "/v1/pairings/publisher/redeem", ...redeemPublisher });
http.route({ path: "/v1/pairings/publisher/redeem-device", ...redeemPublisher });

const redeemProfile = {
  method: "POST" as const,
  handler: httpAction(async (ctx, request) => {
    const rawBody = await request.text();
    if (rawBody.length > maximumBodyCharacters) return json(413, { error: "body_too_large" });
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!isRecord(parsed)) throw new Error("invalid");
      body = parsed;
    } catch {
      return json(400, { error: "invalid_json" });
    }
    const invitation = stringField(body, "invitation", 256);
    const publisherId = canonicalHttpOrigin(stringField(body, "publisherId", 191) ?? "");
    const profileId = stringField(body, "profileId", 128);
    if (!invitation || !publisherId || !profileId) return json(400, { error: "invalid_pairing" });
    const scopes = pairingScopes(request, body, profileId);
    if (!scopes) return json(400, { error: "invalid_pairing" });
    const auth = await authenticatePublisher(ctx, request, rawBody, publisherId);
    if (!auth) return json(401, { error: "unauthorized" });
    const result = await ctx.runMutation(internal.pairing.redeemProfileInvitation, {
      ...scopes,
      tokenHash: await sha256(invitation),
      publisherOwnerUserId: auth.publisherOwnerUserId,
      publisherKeyId: auth.keyId,
      publisherId,
      profileId,
      now: Date.now(),
    });
    return result.ok ? json(201, result) : json(400, { error: result.reason });
  }),
};
http.route({ path: "/v1/pairings/profile/redeem", ...redeemProfile });
http.route({ path: "/v1/pairings/profile/redeem-device", ...redeemProfile });

const serverNoticeKeys = ["body", "deepLink", "kind", "noticeId", "profileId", "publisherId", "title", "version"];

// TAL-2665: exactly the v1 fields, each bounded; `kind` names the device preference that gates the notice.
function parseServerNotice(value: Record<string, unknown>) {
  if (Object.keys(value).sort().join() !== serverNoticeKeys.join() || value.version !== 1 || value.kind !== "update_available") return null;
  const noticeId = stringField(value, "noticeId", 200);
  const publisherId = canonicalHttpOrigin(stringField(value, "publisherId", 191) ?? "");
  const profileId = stringField(value, "profileId", 128);
  const title = stringField(value, "title", 80);
  const body = stringField(value, "body", 300);
  const deepLink = stringField(value, "deepLink", 512);
  if (!noticeId || !publisherId || !profileId || !title || !body || !deepLink || !safePath(deepLink)) return null;
  return { noticeId, publisherId, profileId, title, body, deepLink };
}

http.route({
  pathPrefix: "/v1/publishers/",
  method: "PUT",
  handler: httpAction(async (ctx, request) => {
    const parts = pathParts(request);
    const publisherId = canonicalHttpOrigin(parts[2] ?? "");
    if (!publisherId) return json(404, { error: "not_found" });
    const rawBody = await request.text();
    if (rawBody.length > maximumBodyCharacters) return json(413, { error: "body_too_large" });
    const auth = await authenticatePublisher(ctx, request, rawBody, publisherId);
    if (!auth) return json(401, { error: "unauthorized" });
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!isRecord(parsed)) throw new Error("invalid");
      body = parsed;
    } catch {
      return json(400, { error: "invalid_json" });
    }

    const profileId = parts[3] === "profiles" ? parts[4] : null;
    if (!profileId) return json(404, { error: "not_found" });

    if (parts.length === 8 && parts[5] === "sessions" && parts[7] === "activity") {
      const sessionId = parts[6];
      const eventId = stringField(body, "eventId", 191);
      const revision = numberField(body, "revision");
      const state =
        body.state === null || !eventId || revision === null
          ? null
          : parseState(body.state, { eventId, revision });
      if (!sessionId || !eventId || revision === null || !Number.isSafeInteger(revision) || state === null && body.state !== null) {
        return json(400, { error: "invalid_state" });
      }
      if (state && state.sessionId !== sessionId) return json(400, { error: "session_mismatch" });
      const result = await ctx.runMutation(internal.publishers.acceptState, {
        profileId,
        ...auth,
        sessionId,
        eventId,
        revision,
        state: state
          ? {
              sessionId: state.sessionId,
              streamId: state.streamId,
              title: state.title,
              phase: state.phase,
              activityPhase: state.activityPhase,
              startedAt: state.startedAt,
              updatedAt: state.updatedAt,
              toolCount: state.toolCount,
              activityAt: state.activityAt,
              currentTool: state.currentTool,
              planCompleted: state.planCompleted,
              planTotal: state.planTotal,
              workerCount: state.workerCount,
              deepLink: state.deepLink,
              origin: state.origin,
              alertEligible: state.alertEligible,
              approvalHeadId: state.approvalHeadId,
              inputHeadId: state.inputHeadId,
              decisionReviewId: state.decisionReviewId,
              decisionReviewTitle: state.decisionReviewTitle,
              agentNotices: state.agentNotices,
            }
          : null,
      });
      const status = result.status === "accepted" || result.status === "duplicate" ? 200 : 409;
      return json(status, result);
    }

    if (parts.length === 8 && parts[5] === "sessions" && parts[7] === "started") {
      const event = parseSessionStarted(body);
      if (!event || event.sessionId !== parts[6]) return json(400, { error: "invalid_session_started" });
      if (event.publisherId !== publisherId || event.profileId !== profileId) return json(403, { error: "profile_mismatch" });
      const result = await ctx.runMutation(internal.publishers.acceptSessionStarted, {
        profileId,
        ...auth,
        sessionId: event.sessionId,
        eventId: event.eventId,
        startedAt: event.startedAt,
      });
      return json(result.status === "accepted" ? 200 : 409, result);
    }

    if (parts.length === 7 && parts[5] === "notices") {
      const notice = parseServerNotice(body);
      if (!notice || notice.noticeId !== parts[6]) return json(400, { error: "invalid_server_notice" });
      if (notice.publisherId !== publisherId || notice.profileId !== profileId) return json(403, { error: "profile_mismatch" });
      const result = await ctx.runMutation(internal.publishers.acceptServerNotice, {
        profileId,
        ...auth,
        noticeId: notice.noticeId,
        title: notice.title,
        body: notice.body,
        deepLink: notice.deepLink,
      });
      return json(result.status === "accepted" ? 200 : 409, result);
    }

    if (parts.length === 8 && parts[5] === "sessions" && parts[7] === "viewed") {
      const through = numberField(body, "through");
      if (!parts[6] || through === null || !Number.isSafeInteger(through)) return json(400, { error: "invalid_viewed" });
      const result = await ctx.runMutation(internal.publishers.acknowledgeViewedSession, {
        profileId,
        ...auth,
        sessionId: parts[6],
        through,
      });
      return json(result.status === "accepted" ? 200 : 409, result);
    }

    if (parts.length === 6 && parts[5] === "snapshot") {
      const snapshotId = stringField(body, "snapshotId", 191);
      const rawStates = body.states;
      if (!snapshotId || !Array.isArray(rawStates) || rawStates.length > 500) {
        return json(400, { error: "invalid_snapshot" });
      }
      const states = rawStates.map((state) => parseState(state));
      if (states.some((state) => state === null)) return json(400, { error: "invalid_snapshot" });
      const result = await ctx.runMutation(internal.publishers.acceptSnapshot, {
        profileId,
        ...auth,
        snapshotId,
        states: states as Exclude<(typeof states)[number], null>[],
      });
      const status = result.status === "accepted" ? 200 : 409;
      return json(status, result);
    }

    return json(404, { error: "not_found" });
  }),
});

http.route({
  path: "/v1/auth/session",
  method: "DELETE",
  handler: httpAction(async (ctx, request) => {
    const credential = bearer(request);
    if (!credential) return json(401, { error: "unauthorized" });
    const result = await ctx.runMutation(internal.auth.revokeSession, {
      tokenHash: await sha256(credential),
      now: Date.now(),
    });
    return mutationResponse(result, 404, "session_not_found");
  }),
});

http.route({
  pathPrefix: "/v1/devices/",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const parts = pathParts(request);
    const deviceId = parts[2];
    if (!deviceId || parts.length !== 4 || parts[3] !== "publisher-subscriptions") {
      return json(404, { error: "not_found" });
    }
    const auth = await authenticateUser(ctx, request);
    if (!auth) return json(401, { error: "unauthorized" });
    const publishers = await ctx.runQuery(internal.subscriptions.listForDevice, {
      userId: auth.userId,
      deviceId,
      relaySessionId: auth.sessionId,
    });
    return publishers ? json(200, { publishers }) : json(404, { error: "not_found" });
  }),
});

http.route({
  pathPrefix: "/v1/devices/",
  method: "PUT",
  handler: httpAction(async (ctx, request) => {
    const parts = pathParts(request);
    const deviceId = parts[2];
    if (!deviceId) return json(404, { error: "not_found" });
    const auth = await authenticateUser(ctx, request);
    if (!auth) return json(401, { error: "unauthorized" });
    const body = await readJson(request);
    if (!body) return json(400, { error: "invalid_json" });

    if (parts.length === 4 && parts[3] === "publisher-subscriptions") {
      const publisherId = canonicalHttpOrigin(stringField(body, "publisherId", 191) ?? "");
      const subscribed = body.subscribed;
      if (!publisherId || typeof subscribed !== "boolean") {
        return json(400, { error: "invalid_subscription" });
      }
      const result = await ctx.runMutation(internal.subscriptions.setForDevice, {
        userId: auth.userId,
        deviceId,
        relaySessionId: auth.sessionId,
        publisherId,
        subscribed,
        now: Date.now(),
      });
      return mutationResponse(result, 404, "not_found");
    }

    if (parts.length === 3) {
      const label = stringField(body, "label", 80);
      const apsEnvironment = body.apsEnvironment;
      const bundleId = talariaBundleId(stringField(body, "bundleId", 255) ?? "", apsEnvironment);
      const pushToken = optionalApnsTokenField(body, "pushToken");
      const clearPushToken = body.pushToken === null;
      const pushToStartToken = optionalApnsTokenField(body, "pushToStartToken");
      const clearPushToStartToken = body.pushToStartToken === null;
      const preferences = parsePreferences(body.preferences);
      if (
        !label ||
        !bundleId ||
        (apsEnvironment !== "sandbox" && apsEnvironment !== "production") ||
        pushToken === null ||
        pushToStartToken === null ||
        !preferences
      ) {
        return json(400, { error: "invalid_device" });
      }
      const registration = {
        userId: auth.userId,
        sessionId: auth.sessionId,
        sessionExpiresAt: auth.expiresAt,
        deviceId,
        label,
        bundleId,
        apsEnvironment: apsEnvironment as ApsEnvironment,
        pushToken,
        clearPushToken,
        pushToStartToken,
        clearPushToStartToken,
        preferences,
        now: Date.now(),
      };
      let result = await ctx.runMutation(internal.devices.upsertDevice, registration);
      while (result.activityCleanupPending) {
        if (!await authenticateUser(ctx, request)) return json(401, { error: "unauthorized" });
        result = await ctx.runMutation(internal.devices.upsertDevice, { ...registration, now: Date.now() });
      }
      return result.ok ? json(200, result) : json(401, { error: "unauthorized" });
    }

    if (parts.length === 5 && parts[3] === "live-activities") {
      const activityId = parts[4];
      const mode = body.mode;
      const rawPublisherId = optionalStringField(body, "publisherId", 191);
      const publisherId = rawPublisherId ? canonicalHttpOrigin(rawPublisherId) : rawPublisherId;
      const sessionId = optionalStringField(body, "sessionId", 191);
      const streamId = optionalStringField(body, "streamId", 191);
      const attributesType = stringField(body, "attributesType", 120);
      const schemaVersion = numberField(body, "schemaVersion");
      const activityPushToken = optionalApnsTokenField(body, "activityPushToken");
      if (activityPushToken === null) return json(400, { error: "invalid_device" });
      const seededLocally = body.seededLocally ?? false;
      if (
        !activityId ||
        (mode !== "per_session" && mode !== "all_running") ||
        publisherId === null ||
        sessionId === null ||
        streamId === null ||
        !attributesType ||
        schemaVersion === null ||
        !Number.isSafeInteger(schemaVersion) ||
        !activityPushToken ||
        typeof seededLocally !== "boolean"
      ) {
        return json(400, { error: "invalid_activity" });
      }
      const result = await ctx.runMutation(internal.devices.registerActivity, {
        userId: auth.userId,
        deviceId,
        relaySessionId: auth.sessionId,
        activityId,
        mode: mode as ActivityMode,
        publisherId,
        sessionId,
        streamId,
        attributesType,
        schemaVersion,
        activityPushToken,
        seededLocally,
        now: Date.now(),
      });
      return mutationResponse(result, 400, "invalid_activity");
    }

    return json(404, { error: "not_found" });
  }),
});

http.route({
  pathPrefix: "/v1/devices/",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const parts = pathParts(request);
    const deviceId = parts[2];
    if (!deviceId || parts.length !== 4 || parts[3] !== "test-notification") {
      return json(404, { error: "not_found" });
    }
    const auth = await authenticateUser(ctx, request);
    if (!auth) return json(401, { error: "unauthorized" });
    const result = await ctx.runMutation(internal.devices.sendTestNotification, { userId: auth.userId, deviceId });
    switch (result.status) {
      case "queued": return json(202, result);
      case "not_found": return json(404, { error: result.status });
      case "no_push_token": return json(409, { error: result.status });
      case "rate_limited":
        return json(429, { error: result.status }, { "retry-after": String(Math.ceil(result.retryAfterMs / 1_000)) });
    }
  }),
});

http.route({
  pathPrefix: "/v1/devices/",
  method: "DELETE",
  handler: httpAction(async (ctx, request) => {
    const parts = pathParts(request);
    const deviceId = parts[2];
    if (!deviceId) return json(404, { error: "not_found" });
    const auth = await authenticateUser(ctx, request);
    if (!auth) return json(401, { error: "unauthorized" });
    if (parts.length === 3) {
      const result = await ctx.runMutation(internal.devices.revokeDevice, {
        userId: auth.userId,
        deviceId,
        now: Date.now(),
      });
      return mutationResponse(result, 404, "device_not_found");
    }
    if (parts.length === 5 && parts[3] === "live-activities") {
      const result = await ctx.runMutation(internal.devices.endActivity, {
        userId: auth.userId,
        deviceId,
        activityId: parts[4]!,
        now: Date.now(),
      });
      return mutationResponse(result, 404, "activity_not_found");
    }
    return json(404, { error: "not_found" });
  }),
});

http.route({
  path: "/v1/publisher-enrollment",
  method: "DELETE",
  handler: httpAction(async (ctx, request) => {
    const auth = await authenticateUser(ctx, request);
    if (!auth) return json(401, { error: "unauthorized" });
    const publisherId = canonicalHttpOrigin(new URL(request.url).searchParams.get("publisherId") ?? "");
    if (!publisherId) return json(400, { error: "publisher_required" });
    const result = await ctx.runMutation(internal.subscriptions.revokePublisher, {
      userId: auth.userId,
      publisherId,
      relaySessionId: auth.sessionId,
      now: Date.now(),
    });
    return mutationResponse(result, 404, "publisher_not_enrolled");
  }),
});

http.route({
  path: "/v1/publisher-keys",
  method: "DELETE",
  handler: httpAction(async (ctx, request) => {
    const auth = await authenticateUser(ctx, request);
    if (!auth) return json(401, { error: "unauthorized" });
    const publisherId = canonicalHttpOrigin(new URL(request.url).searchParams.get("publisherId") ?? "");
    if (!publisherId) return json(400, { error: "publisher_required" });
    const result = await ctx.runMutation(internal.subscriptions.revokePublisherKeys, {
      userId: auth.userId,
      publisherId,
      now: Date.now(),
    });
    return mutationResponse(result, 404, "publisher_not_owned");
  }),
});

http.route({
  path: "/v1/activity-completions",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const auth = await authenticateUser(ctx, request);
    const deviceId = request.headers.get("x-talaria-device-id")?.trim();
    if (!auth || !deviceId) return json(401, { error: "unauthorized" });
    const result = await ctx.runQuery(internal.completions.list, {
      userId: auth.userId, deviceId, relaySessionId: auth.sessionId,
      paginationOpts: { numItems: 100, cursor: new URL(request.url).searchParams.get("cursor") },
    });
    return result ? json(200, result) : json(403, { error: "unauthorized" });
  }),
});

http.route({
  path: "/v1/activity-completions/acknowledge",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const auth = await authenticateUser(ctx, request);
    const deviceId = request.headers.get("x-talaria-device-id")?.trim();
    if (!auth || !deviceId) return json(401, { error: "unauthorized" });
    let body: unknown;
    try { body = await request.json(); } catch { return json(400, { error: "invalid_json" }); }
    if (!isRecord(body) || !Array.isArray(body.ids) || body.ids.length > 100
      || body.ids.some((id) => typeof id !== "string" || id.length > 64 || !/^[a-z0-9]+$/.test(id))) {
      return json(400, { error: "invalid_completion_ids" });
    }
    const result = await ctx.runMutation(internal.completions.acknowledge, {
      userId: auth.userId, deviceId, relaySessionId: auth.sessionId, ids: body.ids as string[],
    });
    return mutationResponse(result, 403, "unauthorized");
  }),
});

http.route({
  path: "/v1/activity-snapshot",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const deviceId = request.headers.get("x-talaria-device-id")?.trim();
    const auth = await authenticateUser(ctx, request);
    if (!deviceId || !auth) {
      return json(401, { error: "unauthorized" });
    }
    const mode = url.searchParams.get("mode");
    const now = Date.now();
    const excludedPublisherIds = await ctx.runQuery(internal.subscriptions.excludedPublisherIds, {
      userId: auth.userId,
      deviceId,
    });
    if (!excludedPublisherIds) return json(404, { error: "not_found" });
    const excluded = new Set(excludedPublisherIds);
    if (mode === "all_running") {
      const states = await ctx.runQuery(internal.publishers.listCurrentStates, {
        userId: auth.userId,
        relaySessionId: auth.sessionId,
        deviceId,
        now,
      });
      const visible = states.filter((state) => !excluded.has(state.publisherId));
      return json(200, {
        aggregate: makeAggregate(visible, now, true),
        ...(url.searchParams.get("includeWaitingCount") === "true" ? { waitingCount: countWaitingSessions(visible, now) } : {}),
      });
    }
    if (mode === "per_session") {
      const publisherId = canonicalHttpOrigin(url.searchParams.get("publisherId") ?? "");
      const sessionId = url.searchParams.get("sessionId");
      if (!publisherId || !sessionId) return json(400, { error: "session_required" });
      if (excluded.has(publisherId)) return json(200, { aggregate: null });
      const states = await ctx.runQuery(internal.publishers.listCurrentStates, { userId: auth.userId, relaySessionId: auth.sessionId, deviceId, now });
      return json(200, { aggregate: makeAggregate(states.filter((state) =>
        state.publisherId === publisherId && state.sessionId === sessionId), now, true) });
    }
    return json(400, { error: "invalid_mode" });
  }),
});

const publisherSignatureHeaders = ["x-talaria-key-id", "x-talaria-timestamp", "x-talaria-nonce", "x-talaria-signature"];
const ticketKeyPattern = /^[A-Z][A-Z0-9]{0,15}-[1-9][0-9]{0,9}$/u;

/** Feedback is off until the operator token is provisioned; then only that bearer may read the queue. */
async function feedbackGate(request: Request, operator: boolean): Promise<Response | null> {
  const access = await operatorAccess(operator ? bearer(request) : null);
  if (access === "disabled") return json(404, { error: "not_found" });
  return !operator || access === "granted" ? null : json(401, { error: "unauthorized" });
}

http.route({
  path: "/v1/feedback",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const closed = await feedbackGate(request, false);
    if (closed) return closed;
    const body = await readBounded(request, maximumFeedbackBytes + maximumDiagnosticReportBytes + 32);
    if (!body) return json(400, { error: "body_too_large" });
    const rawBody = new TextDecoder().decode(body);
    const rawBytes = body.byteLength;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return json(400, { error: "invalid_json" });
    }
    const split = splitFeedbackDiagnostics(parsed);
    if (split && (split.diagnostics ? new TextEncoder().encode(JSON.stringify(split.report)).byteLength : rawBytes) > maximumFeedbackBytes) {
      return json(400, { error: "body_too_large" });
    }
    const payload = split && parseFeedbackReport(split.report);
    if (!split || !payload) return json(400, { error: "invalid_feedback" });
    // Any signature header makes this a verified attempt: a bad one is refused, never downgraded.
    const signed = publisherSignatureHeaders.some((header) => request.headers.has(header));
    const publisher = signed ? await authenticatePublisher(ctx, request, rawBody, null) : undefined;
    if (publisher === null || (split.diagnostics && !publisher)) return json(401, { error: "unauthorized" });
    const now = Date.now();
    const uploadTokens = (payload.attachments ?? []).map(() => randomToken());
    const result = await ctx.runMutation(internal.feedback.submit, {
      payload,
      diagnosticReports: split.diagnostics,
      payloadHash: await sha256(JSON.stringify(payload) + (split.diagnostics ? new TextDecoder().decode(split.diagnostics) : "")),
      installHash: await sha256(payload.installId),
      uploadTokenHashes: await Promise.all(uploadTokens.map((token) => sha256Hex(token))),
      attachmentsDisabled: attachmentsDisabled(),
      now,
      publisher,
    });
    switch (result.status) {
      case "accepted":
        return json(202, {
          reportId: result.reportId,
          ...(result.attachments
            ? {
                attachments: result.attachments.map((admission) => admission.status === "accepted"
                  ? { index: admission.index, status: admission.status, uploadToken: uploadTokens[admission.index], expiresAt: admission.expiresAt }
                  : admission),
              }
            : {}),
        });
      case "diagnostics_disabled":
        return json(400, { error: "attachments_disabled" });
      case "idempotency_conflict":
        return json(409, { error: "idempotency_conflict" });
      case "rate_limited":
        return json(429, { error: "rate_limited" }, { "retry-after": String(Math.ceil(result.retryAfterMs / 1_000)) });
      case "unauthorized":
        return json(401, { error: "unauthorized" });
    }
  }),
});

/** Operator kill switch: refuses every new attachment and upload without a deploy. */
function attachmentsDisabled(): boolean {
  return process.env.FEEDBACK_ATTACHMENTS_DISABLED?.trim() === "1";
}

/** `/v1/feedback/{reportId}/attachments/{index}`, or null for any other path. */
function attachmentPath(request: Request): { reportId: string; index: number } | null {
  const parts = pathParts(request);
  const [, , reportId, segment, index] = parts;
  if (parts.length !== 5 || !reportId || segment !== "attachments" || !/^\d$/u.test(index ?? "")) return null;
  return Number(index) < attachmentLimits.maxAttachments ? { reportId, index: Number(index) } : null;
}

/** Read at most `bytes`; cancel as soon as the stream runs past. */
async function readBounded(request: Request, bytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const body = new Uint8Array(bytes);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.byteLength > bytes) {
      await reader.cancel();
      return null;
    }
    body.set(value, length);
    length += value.byteLength;
  }
  return body.subarray(0, length);
}

function uploadRefusal(status: "unauthorized" | "expired"): Response {
  return status === "expired" ? json(410, { error: "upload_expired" }) : json(401, { error: "unauthorized" });
}

http.route({
  pathPrefix: "/v1/feedback/",
  method: "PUT",
  handler: httpAction(async (ctx, request) => {
    const closed = await feedbackGate(request, false);
    if (closed) return closed;
    const target = attachmentPath(request);
    if (!target) return json(404, { error: "not_found" });
    if (attachmentsDisabled()) return json(503, { error: "attachments_disabled" });
    const token = bearer(request);
    if (!token) return json(401, { error: "unauthorized" });
    const tokenHash = await sha256Hex(token);
    const slot = await ctx.runQuery(internal.feedback.uploadSlot, { ...target, tokenHash, now: Date.now() });
    if (slot.status !== "ok") return uploadRefusal(slot.status);
    // Checked before reading, so an oversize or unframed body is refused without buffering it.
    if (request.headers.get("content-length")?.trim() !== String(slot.bytes)) return json(400, { error: "invalid_attachment" });
    const body = await readBounded(request, slot.bytes);
    if (!body || body.byteLength !== slot.bytes || await sha256Hex(body) !== slot.sha256 || !matchesAttachmentType(body, slot.contentType)) {
      return json(400, { error: "invalid_attachment" });
    }
    const storageId = await ctx.storage.store(new Blob([body], { type: "application/octet-stream" }));
    const recorded = await ctx.runMutation(internal.feedback.recordUpload, { ...target, tokenHash, storageId, now: Date.now() })
      .catch(async (error: unknown) => {
        // The commit may have landed before the failure; keep the blob only when the row references it.
        const committed = await ctx.runQuery(internal.feedback.storedAttachment, target).catch(() => storageId);
        if (committed !== storageId) await ctx.storage.delete(storageId);
        throw error;
      });
    if (recorded.status !== "stored") {
      await ctx.storage.delete(storageId);
      return uploadRefusal(recorded.status);
    }
    return json(200, { ...target, status: "stored" });
  }),
});

http.route({
  pathPrefix: "/v1/feedback/",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const closed = await feedbackGate(request, true);
    if (closed) return closed;
    const parts = pathParts(request);
    const reportId = parts[2];
    if (parts.length === 4 && parts[3] === "diagnostic-reports" && reportId) {
      const chunks = await ctx.runQuery(internal.feedback.getDiagnosticReports, { reportId });
      return chunks.length ? new Response(new Blob(chunks), {
        headers: { "content-type": "application/json", "x-content-type-options": "nosniff" },
      }) : json(404, { error: "not_found" });
    }
    const target = attachmentPath(request);
    const storageId = target && await ctx.runQuery(internal.feedback.storedAttachment, target);
    const blob = storageId && await ctx.storage.get(storageId);
    if (!blob) return json(404, { error: "not_found" });
    return new Response(blob, {
      status: 200,
      headers: { "content-type": "application/octet-stream", "x-content-type-options": "nosniff" },
    });
  }),
});

http.route({
  path: "/v1/feedback/queue-status",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const closed = await feedbackGate(request, true);
    if (closed) return closed;
    return json(200, await ctx.runQuery(internal.feedback.queueStatus, {}), { "cache-control": "no-store" });
  }),
});

http.route({
  path: "/v1/feedback/pending",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const closed = await feedbackGate(request, true);
    if (closed) return closed;
    const rawLimit = new URL(request.url).searchParams.get("limit");
    const limit = rawLimit === null ? 50 : Number(rawLimit);
    if (!/^\d+$/u.test(rawLimit ?? "50") || limit < 1 || limit > 50) return json(400, { error: "invalid_limit" });
    return json(200, { reports: await ctx.runQuery(internal.feedback.listPending, { limit }) });
  }),
});

http.route({
  pathPrefix: "/v1/feedback/",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const closed = await feedbackGate(request, true);
    if (closed) return closed;
    const [, , reportId, operation, ...extra] = pathParts(request);
    if (!reportId || extra.length) return json(404, { error: "not_found" });
    if (operation === "defer") {
      const failureStage = (await readJson(request))?.failureStage;
      if (failureStage !== undefined && !isReportFailureStage(failureStage)) {
        return json(400, { error: "invalid_failure_stage" });
      }
      const found = await ctx.runMutation(internal.feedback.deferDelivery, { reportId, failureStage });
      return found ? new Response(null, { status: 204 }) : json(404, { error: "not_found" });
    }
    if (operation !== "ack") return json(404, { error: "not_found" });
    const body = await readJson(request);
    const ticketKey = body?.ticketKey;
    if (!body || Object.keys(body).length !== 1 || typeof ticketKey !== "string" || !ticketKeyPattern.test(ticketKey)) {
      return json(400, { error: "invalid_ticket_key" });
    }
    const result = await ctx.runMutation(internal.feedback.acknowledge, { reportId, ticketKey, now: Date.now() });
    switch (result.status) {
      case "delivered":
        return json(200, { reportId, ticketKey, status: "delivered" });
      case "not_found":
        return json(404, { error: "not_found" });
      case "ticket_key_conflict":
        return json(409, { error: "ticket_key_conflict" });
    }
  }),
});

export default http;
