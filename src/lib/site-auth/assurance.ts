import "server-only";

import type { NextRequest } from "next/server";

import {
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
  isPhiAuthStrongFactorMethodKey,
  PHI_AUTH_SECOND_FACTOR_METHOD_KEYS,
  PHI_AUTH_SECOND_FACTOR_SESSION_METHOD_KEYS,
  PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE,
  PHI_AUTH_SESSION_STATES,
  readPhiFactorDemand,
  type PhiAuthFactorRequirement,
  type PhiAuthSecondFactorMethodKey,
  type PhiAuthSessionState,
} from "@/lib/site-auth/contracts";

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
 * What a sign-in asks of this account: its authenticator app and passkeys the Site has on, and only where
 * it has neither, the e-mail code. The code rests beside a strong factor on every level: the mailbox can
 * reset the password, so accepting it there would make the account weaker than the factor it added.
 */
export function usableSecondFactorMethodKeys(
  available: readonly PhiAuthSecondFactorMethodKey[],
  enrolled: readonly PhiAuthSecondFactorMethodKey[],
): PhiAuthSecondFactorMethodKey[] {
  const usable = available.filter((key) => enrolled.includes(key));
  const strong = usable.filter(isPhiAuthStrongFactorMethodKey);
  return strong.length > 0 ? strong : usable;
}

/**
 * What a sign-in is asked where a factor is required: the usable methods, and where the account holds
 * factors of switched-off methods only, those. Such a factor serves one purpose, to reach the set-up of one
 * that counts: without it the password alone would set up a factor of its holder's choosing.
 */
function askedSecondFactorMethodKeys(
  available: readonly PhiAuthSecondFactorMethodKey[],
  held: readonly PhiAuthSecondFactorMethodKey[],
) {
  const usable = usableSecondFactorMethodKeys(available, held);
  return usable.length > 0 ? usable : usableSecondFactorMethodKeys(PHI_AUTH_SECOND_FACTOR_METHOD_KEYS, held);
}

/** The methods of `available` that meet a level. */
function methodKeysMeeting(
  requirement: PhiAuthFactorRequirement | null,
  available: readonly PhiAuthSecondFactorMethodKey[],
) {
  return requirement === "strong-second-factor" ? available.filter(isPhiAuthStrongFactorMethodKey) : [...available];
}

/**
 * Whether a session with these method keys meets a level. A recovery code stands in for the factor the
 * account has, so it is a strong one only where the account has a strong factor.
 */
function meetsFactorRequirement(
  requirement: PhiAuthFactorRequirement,
  authMethodKeys: readonly string[],
  accountHasStrongFactor: boolean,
) {
  if (requirement === "second-factor") return sessionHasSecondFactor(authMethodKeys);
  return authMethodKeys.some(isPhiAuthStrongFactorMethodKey) ||
    (accountHasStrongFactor && authMethodKeys.includes("recovery-code"));
}

/**
 * What a session that waits for its second factor may use, asked afresh -- the workflow read and the
 * sign-in answers name the methods, the session row only the state. In a challenge, what the account is
 * asked for; in an enrollment, every enabled method that meets what binds now.
 */
export async function resolveWorkflowMethodKeys(input: {
  siteId: number;
  userId: number;
  coreRoleFlags: number;
  authState: PhiAuthSessionState;
}): Promise<PhiAuthSecondFactorMethodKey[]> {
  if (input.authState === PHI_AUTH_SESSION_STATES.complete) {
    return [];
  }
  const challenge = input.authState === PHI_AUTH_SESSION_STATES.factorChallengeRequired;
  const [settings, enrolled] = await Promise.all([
    readSiteAuthSettings(input.siteId),
    challenge ? listConfirmedSecondFactorMethodKeys(input.userId, input.siteId) : [],
  ]);
  const available = enabledSecondFactorMethodKeys(settings.methods);
  const demand = settings.policy ? readPhiFactorDemand(settings.policy.factorPolicy, input.coreRoleFlags) : null;
  const binding = demand ? (demand.running ? demand.interim : demand.requirement) : null;
  if (challenge) {
    return binding
      ? askedSecondFactorMethodKeys(available, enrolled)
      : usableSecondFactorMethodKeys(available, enrolled);
  }
  return methodKeysMeeting(binding, available);
}

/**
 * Whether a sign-in that waits for its second factor may enroll one now. Its state was fixed at sign-in
 * and lives as long as the session, so it is asked again: never while the account has a strong factor the
 * Site has on, and where it holds any other factor, switched on or not, only once this session has answered
 * it (or a recovery code) -- else the password alone would be enough to enroll an authenticator of one's own.
 */
export async function pendingSessionMayEnrollFactor(input: {
  siteId: number;
  userId: number;
  authState: PhiAuthSessionState;
  authMethodKeys: readonly string[];
}) {
  if (input.authState !== PHI_AUTH_SESSION_STATES.factorEnrollmentRequired) {
    return false;
  }
  const [settings, enrolled] = await Promise.all([
    readSiteAuthSettings(input.siteId),
    listConfirmedSecondFactorMethodKeys(input.userId, input.siteId),
  ]);
  const available = enabledSecondFactorMethodKeys(settings.methods);
  const asked = askedSecondFactorMethodKeys(available, enrolled);
  if (asked.length === 0) return true;
  if (usableSecondFactorMethodKeys(available, enrolled).some(isPhiAuthStrongFactorMethodKey)) return false;
  return input.authMethodKeys.some((key) =>
    key === "recovery-code" || (asked as readonly string[]).includes(key));
}

/**
 * The state a session with these method keys is in (AUTHENTICATION.md, "Factor levels"). `login` is a
 * sign-in; without it, a session that was complete is judged again.
 *
 * What binds now: while the rule's date is ahead only its `interim`, of a sign-in; once passed the
 * requirement, of everybody; without a date the requirement of each next sign-in, while a running session
 * stays. A session under a running date that does not meet the announced requirement is complete for now
 * and not for good (`deferred`): it records no policy revision, or the revisions would be equal the moment
 * the date passes and nothing would look at it again until its owner signs in anew.
 */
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
  const demand = readPhiFactorDemand(policy.factorPolicy, input.coreRoleFlags);
  const binding = demand.running
    ? (input.login ? demand.interim : null)
    : demand.graceUntil !== null || input.login ? demand.requirement : null;
  const available = enabledSecondFactorMethodKeys(settings.methods);
  /*
   * A second step of a method the Site has switched off counts for nothing. The first key is the sign-in
   * itself: a passkey sign-in stands for itself.
   */
  const counted = input.authMethodKeys.filter((key, index) =>
    index === 0 ||
    !(PHI_AUTH_SECOND_FACTOR_METHOD_KEYS as readonly string[]).includes(key) ||
    (available as readonly string[]).includes(key));
  // A session that carries a strong factor meets every level and is challenged with nothing.
  const sessionStrong = counted.some(isPhiAuthStrongFactorMethodKey);
  const askAccount = !sessionStrong && available.length > 0 && (
    input.login || binding !== null || (demand.running && counted.includes("recovery-code"))
  );
  const enrolled = askAccount ? await listConfirmedSecondFactorMethodKeys(input.userId, input.siteId) : [];
  const usable = usableSecondFactorMethodKeys(available, enrolled);
  const usableStrong = usable.some(isPhiAuthStrongFactorMethodKey);
  // The account holds factors of switched-off methods only: a recovery code has nothing to stand in for.
  const switchedOffOnly = usable.length === 0 && enrolled.length > 0;
  const keys = switchedOffOnly ? counted.filter((key) => key !== "recovery-code") : counted;
  const hasStrong = sessionStrong || usableStrong;
  const deferred = demand.running && !meetsFactorRequirement(demand.requirement!, keys, hasStrong);
  // `0` is older than every revision: a session begun or kept under the date is asked again.
  const settled = () => complete(deferred ? 0 : policy.revision, deferred);
  if (!input.login && binding === null) {
    return settled();
  }
  const unmet = binding !== null && !meetsFactorRequirement(binding, keys, hasStrong);
  const waiting = (state: PhiAuthSessionState, methodKeys: PhiAuthSecondFactorMethodKey[]) => ({
    state,
    policyRevision: policy.revision,
    deferred: false,
    methodKeys,
  });
  /*
   * A sign-in asks whoever has a factor the Site can check, whether the policy demands one or not:
   * somebody who set one up counts on it. A strong factor is asked unless the session carries one (or a
   * recovery code); the e-mail code unless it carries any second factor.
   */
  const answered = usableStrong
    ? sessionStrong || keys.includes("recovery-code")
    : sessionHasSecondFactor(keys);
  if (usable.length > 0 && !answered && (input.login || unmet)) {
    return waiting(PHI_AUTH_SESSION_STATES.factorChallengeRequired, usable);
  }
  // Required and only switched-off factors held: one of them is answered before another is set up.
  if (unmet && switchedOffOnly) {
    const asked = askedSecondFactorMethodKeys(available, enrolled);
    if (!input.authMethodKeys.some((key) => key === "recovery-code" || (asked as readonly string[]).includes(key))) {
      return waiting(PHI_AUTH_SESSION_STATES.factorChallengeRequired, asked);
    }
  }
  if (unmet) {
    const methodKeys = methodKeysMeeting(binding, available);
    if (methodKeys.length === 0) {
      throw new Error("AUTH_REQUIRED_FACTOR_UNAVAILABLE");
    }
    return waiting(PHI_AUTH_SESSION_STATES.factorEnrollmentRequired, methodKeys);
  }
  return settled();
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

/**
 * Records the factor a waiting sign-in just gave, and asks the policy again: a factor that does not meet
 * what binds (an e-mail code under `strong-second-factor`) leaves the session waiting to enroll one that
 * does. Only a complete answer ends the browser's other sessions.
 */
export async function settleSiteAuthenticationSession(input: {
  sessionId: string;
  siteId: number;
  userId: number;
  coreRoleFlags: number;
  authMethodKeys: readonly string[];
  completedMethodKey: PhiAuthSecondFactorMethodKey | "recovery-code";
}) {
  const required = await resolveRequiredSessionState({
    siteId: input.siteId,
    userId: input.userId,
    coreRoleFlags: input.coreRoleFlags,
    authMethodKeys: [...new Set([...input.authMethodKeys, input.completedMethodKey])],
    login: true,
  });
  const done = required.state === PHI_AUTH_SESSION_STATES.complete;
  await updateUserSessionAuthState({
    sessionId: input.sessionId,
    authState: required.state,
    authPolicyRevision: required.policyRevision,
    ...(done ? { assuranceLevel: 2 } : {}),
    authMethodKey: input.completedMethodKey,
  });
  if (done) {
    await supersedeDeviceSessions({ sessionId: input.sessionId, userId: input.userId, siteId: input.siteId });
  }
  return required;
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
