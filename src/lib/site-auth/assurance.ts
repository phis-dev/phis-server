import "server-only";

import type { NextRequest } from "next/server";

import {
  getSiteAuthPolicy,
  pickSiteAuthMethod,
  readSiteAuthSettings,
  type SiteAuthMethod,
} from "@/db/site-auth";
import { listConfirmedSecondFactorMethodKeys } from "@/db/user-auth-factors";
import {
  createUserSession,
  getSessionFromRequest,
  revokeOtherDeviceSessions,
  revokeUserSessionForSite,
  updateUserSessionAuthState,
} from "@/db/user-sessions";
import { createDeviceId, DEVICE_COOKIE_NAME, parseDeviceCookieValue } from "@/lib/auth";
import { logRuntimeEvent } from "@/lib/log";
import {
  PHI_AUTH_FACTOR_AUDIENCE,
  PHI_AUTH_SECOND_FACTOR_METHOD_KEYS,
  PHI_AUTH_SECOND_FACTOR_SESSION_METHOD_KEYS,
  PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE,
  PHI_AUTH_SESSION_STATES,
  type PhiAuthFactorPolicy,
  type PhiAuthSecondFactorMethodKey,
  type PhiAuthSessionState,
} from "@/lib/site-auth/contracts";

/** The audience an account falls in: staff where it holds any Core role, a customer where it holds none. */
export function readPhiAuthFactorAudience(coreRoleFlags: number) {
  return coreRoleFlags !== 0 ? PHI_AUTH_FACTOR_AUDIENCE.staff : PHI_AUTH_FACTOR_AUDIENCE.customers;
}

/**
 * Whether the Site's factor policy asks this person for a second factor at all.
 *
 * The policy names its audience, staff and customers (`PHI_AUTH_FACTOR_AUDIENCE`); the person's
 * effective Core role flags say which one they are. Every place that enforces or protects the required
 * factor asks this one question, so a policy for staff cannot bind a customer in one place and leave a
 * Supporter free in another.
 */
export function siteFactorPolicyRequiresSecondFactor(
  factorPolicy: Pick<PhiAuthFactorPolicy, "requirement" | "audienceFlags">,
  coreRoleFlags: number,
) {
  return (
    factorPolicy.requirement === "second-factor" &&
    (factorPolicy.audienceFlags & readPhiAuthFactorAudience(coreRoleFlags)) !== 0
  );
}

/** Whether a session's recorded methods already include a second factor (or a recovery code for one). */
export function sessionHasSecondFactor(authMethodKeys: readonly string[]) {
  return authMethodKeys.some((key) =>
    (PHI_AUTH_SECOND_FACTOR_SESSION_METHOD_KEYS as readonly string[]).includes(key));
}

/** The second-factor methods the Site has switched on, in their fixed order. */
export function enabledSecondFactorMethodKeys(methods: readonly SiteAuthMethod[]) {
  return PHI_AUTH_SECOND_FACTOR_METHOD_KEYS.filter(
    (key) => pickSiteAuthMethod(methods, key, "second-factor")?.enabled === true,
  );
}

/** Whether the Site has this second-factor method switched on. */
export async function isSecondFactorMethodEnabled(siteId: number, methodKey: PhiAuthSecondFactorMethodKey) {
  const settings = await readSiteAuthSettings(siteId);
  return enabledSecondFactorMethodKeys(settings.methods).includes(methodKey);
}

/**
 * The methods the workflow offers in a state that waits for a second factor: in a challenge, the
 * enabled ones the person has a factor for; in an enrollment, every enabled one.
 */
function pickWorkflowMethodKeys(
  available: readonly PhiAuthSecondFactorMethodKey[],
  enrolled: readonly PhiAuthSecondFactorMethodKey[],
) {
  const usable = available.filter((key) => enrolled.includes(key));
  return usable.length > 0
    ? { state: PHI_AUTH_SESSION_STATES.factorChallengeRequired, methodKeys: usable }
    : { state: PHI_AUTH_SESSION_STATES.factorEnrollmentRequired, methodKeys: [...available] };
}

/**
 * What a session that waits for its second factor may use, asked afresh -- the workflow read and the
 * sign-in answers name the methods, the session row only the state.
 */
export async function resolveWorkflowMethodKeys(input: {
  siteId: number;
  userId: number;
  authState: PhiAuthSessionState;
}): Promise<PhiAuthSecondFactorMethodKey[]> {
  if (input.authState === PHI_AUTH_SESSION_STATES.complete) {
    return [];
  }
  const [settings, enrolled] = await Promise.all([
    readSiteAuthSettings(input.siteId),
    listConfirmedSecondFactorMethodKeys(input.userId, input.siteId),
  ]);
  const available = enabledSecondFactorMethodKeys(settings.methods);
  return input.authState === PHI_AUTH_SESSION_STATES.factorChallengeRequired
    ? available.filter((key) => enrolled.includes(key))
    : available;
}

/**
 * Whether a sign-in that waits for its second factor may enroll one now. Its state was fixed at sign-in
 * and lives as long as the session, so it is asked again: a factor enrolled since then must be answered,
 * not joined by another.
 */
export async function pendingSessionMayEnrollFactor(input: {
  siteId: number;
  userId: number;
  authState: PhiAuthSessionState;
}) {
  if (input.authState !== PHI_AUTH_SESSION_STATES.factorEnrollmentRequired) {
    return false;
  }
  const usable = await resolveWorkflowMethodKeys({
    ...input,
    authState: PHI_AUTH_SESSION_STATES.factorChallengeRequired,
  });
  return usable.length === 0;
}

/**
 * A grace deadline that has not passed yet: the requirement is announced and not in force. A sign-in
 * without the second factor is complete, and so is a running session -- complete for now and not for
 * good. Neither may record the policy revision it was checked against, or the revisions are equal the
 * moment the deadline passes and nothing looks at the session again until its owner signs in anew -- up
 * to the session's full lifetime.
 */
function graceIsRunning(graceUntil: string | null) {
  return graceUntil !== null && new Date(graceUntil).getTime() > Date.now();
}

export async function resolveRequiredSessionState(input: {
  siteId: number;
  userId: number;
  coreRoleFlags: number;
  authMethodKeys: readonly string[];
  login: boolean;
  /** The Site's auth settings where the caller has just read them, so the row is not read again. */
  settings?: Awaited<ReturnType<typeof readSiteAuthSettings>>;
}) {
  // Policy and methods from one read of the row both live in.
  const settings = input.settings ?? await readSiteAuthSettings(input.siteId);
  const policy = settings.policy;
  const complete = (policyRevision: number, deferred: boolean) => ({
    state: PHI_AUTH_SESSION_STATES.complete as PhiAuthSessionState,
    policyRevision,
    deferred,
    methodKeys: [] as PhiAuthSecondFactorMethodKey[],
  });
  if (!policy) {
    return complete(1, false);
  }
  if (sessionHasSecondFactor(input.authMethodKeys)) {
    return complete(policy.revision, false);
  }
  // Without a deadline the requirement binds from the next sign-in, and a session that is already
  // complete stays so. A deadline ahead binds nobody yet; one passed -- or set in the past -- binds every
  // sign-in and every running session.
  const required = siteFactorPolicyRequiresSecondFactor(policy.factorPolicy, input.coreRoleFlags);
  const deferred = required && graceIsRunning(policy.factorPolicy.graceUntil);
  const binds = required && !deferred && (policy.factorPolicy.graceUntil !== null || input.login);
  const available = enabledSecondFactorMethodKeys(settings.methods);
  if (!binds) {
    // A sign-in asks whoever has a factor the Site can check, whether the policy demands one or not:
    // somebody who set one up counts on it.
    if (input.login && available.length > 0) {
      const enrolled = await listConfirmedSecondFactorMethodKeys(input.userId, input.siteId);
      const usable = available.filter((key) => enrolled.includes(key));
      if (usable.length > 0) {
        return {
          state: PHI_AUTH_SESSION_STATES.factorChallengeRequired as PhiAuthSessionState,
          policyRevision: policy.revision,
          deferred: false,
          methodKeys: usable,
        };
      }
    }
    // `0` is older than every revision: a session begun or kept under the deadline is asked again.
    return complete(deferred ? 0 : policy.revision, deferred);
  }
  if (available.length === 0) {
    throw new Error("AUTH_REQUIRED_FACTOR_UNAVAILABLE");
  }
  const enrolled = await listConfirmedSecondFactorMethodKeys(input.userId, input.siteId);
  return {
    ...pickWorkflowMethodKeys(available, enrolled),
    policyRevision: policy.revision,
    deferred: false,
  };
}

/**
 * A complete sign-in is the newest of its browser: the user's other live sessions on this Site with the
 * same device id are revoked. Only ever for a complete session (`revokeOtherDeviceSessions`).
 */
async function supersedeDeviceSessions(input: { sessionId: string; userId: number; siteId: number }) {
  const revoked = await revokeOtherDeviceSessions(input.sessionId);
  if (revoked > 0) {
    logRuntimeEvent("info", "auth.session.device_superseded", {
      message: "A sign-in revoked the older sessions of the same browser.",
      userId: input.userId,
      targetType: "session",
      targetId: input.sessionId,
      meta: { siteId: input.siteId, revoked },
    });
  }
}

/**
 * Starts the session a sign-in ends in, and ends the one the browser arrived with.
 *
 * The response overwrites the session cookie, but overwriting a cookie does not end the session it
 * named: a copy taken earlier would go on working until it expired. So a session the request carries
 * for this Site is revoked, whoever it belonged to, once the new one exists -- revoking first would
 * leave the browser signed out if creating the new one failed. Only a cookie whose secret verifies
 * counts; a forged or foreign one names nothing this browser may end.
 *
 * The session records the browser's device id, a new one where it carries none; the caller writes it back
 * as the `phis_device` cookie (`setDeviceCookie`). A session that is complete at once ends the user's
 * other sessions of that browser here; one that waits for its second factor does so when it completes.
 */
export async function beginSiteAuthenticationSession(input: {
  request: NextRequest;
  userId: number;
  siteId: number;
  coreRoleFlags: number;
  authMethodKeys: string[];
  nextPath: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  /** The Site's auth settings where the caller has just read them, so the row is not read again. */
  settings?: Awaited<ReturnType<typeof readSiteAuthSettings>>;
}) {
  const settings = input.settings ?? await readSiteAuthSettings(input.siteId);
  const required = await resolveRequiredSessionState({
    settings,
    siteId: input.siteId,
    userId: input.userId,
    coreRoleFlags: input.coreRoleFlags,
    authMethodKeys: input.authMethodKeys,
    login: true,
  });
  const deviceId = parseDeviceCookieValue(input.request.cookies.get(DEVICE_COOKIE_NAME)?.value) ?? createDeviceId();
  const session = await createUserSession({
    userId: input.userId,
    siteId: input.siteId,
    // A sign-in that carried its own second factor (a passkey) is at the level a completed challenge is.
    assuranceLevel: required.state !== PHI_AUTH_SESSION_STATES.complete
      ? 0
      : sessionHasSecondFactor(input.authMethodKeys) ? 2 : 1,
    authState: required.state,
    authPolicyRevision: required.policyRevision,
    authMethodKeys: input.authMethodKeys,
    lifetimeDays: settings.policy?.sessionPolicy.lifetimeDays ?? PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE.default,
    nextPath: input.nextPath,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
    deviceId,
  });
  const previous = await getSessionFromRequest(input.request, input.siteId, {
    allowDisabled: true,
    allowIncomplete: true,
    allowPasswordChangeRequired: true,
  });
  if (previous) {
    await revokeUserSessionForSite({
      sessionId: previous.id,
      userId: previous.userId,
      siteId: input.siteId,
    });
  }
  if (required.state === PHI_AUTH_SESSION_STATES.complete) {
    await supersedeDeviceSessions({ sessionId: session.id, userId: input.userId, siteId: input.siteId });
  }
  return {
    ...session,
    deviceId,
    authState: required.state,
    policyRevision: required.policyRevision,
    /** What the workflow offers when the session waits for its second factor; empty when complete. */
    workflowMethodKeys: required.methodKeys,
  };
}

export async function completeSiteAuthenticationSession(input: {
  sessionId: string;
  siteId: number;
  userId: number;
  coreRoleFlags: number;
  authMethodKeys: readonly string[];
  completedMethodKey: PhiAuthSecondFactorMethodKey | "recovery-code";
}) {
  const policy = await getSiteAuthPolicy(input.siteId);
  const policyRevision = policy?.revision ?? 1;
  await updateUserSessionAuthState({
    sessionId: input.sessionId,
    authState: PHI_AUTH_SESSION_STATES.complete,
    authPolicyRevision: policyRevision,
    assuranceLevel: 2,
    authMethodKey: input.completedMethodKey,
  });
  await supersedeDeviceSessions({ sessionId: input.sessionId, userId: input.userId, siteId: input.siteId });
  return { state: PHI_AUTH_SESSION_STATES.complete, policyRevision } as const;
}

export async function reevaluateCompleteSession(input: {
  sessionId: string;
  siteId: number;
  userId: number;
  coreRoleFlags: number;
  authMethodKeys: readonly string[];
  authPolicyRevision: number;
}) {
  const settings = await readSiteAuthSettings(input.siteId);
  const policy = settings.policy;
  if (!policy || policy.revision <= input.authPolicyRevision) {
    return PHI_AUTH_SESSION_STATES.complete;
  }
  const required = await resolveRequiredSessionState({
    settings,
    siteId: input.siteId,
    userId: input.userId,
    coreRoleFlags: input.coreRoleFlags,
    authMethodKeys: input.authMethodKeys,
    login: false,
  });
  if (required.deferred) {
    // Asked again on the next request, and on every one after it, until the deadline has passed.
    return required.state;
  }
  await updateUserSessionAuthState({
    sessionId: input.sessionId,
    authState: required.state,
    authPolicyRevision: required.policyRevision,
  });
  return required.state;
}
