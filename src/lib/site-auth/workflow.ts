import "server-only";

import { NextResponse } from "next/server";

import { getSiteAuthLimits } from "@/db/site-auth";
import { getEffectiveUserSiteAuthorization, recordUserSiteLogin } from "@/db/user-site-memberships";
import type { getSessionFromRequest } from "@/db/user-sessions";
import { setAreaCookie } from "@/lib/auth";
import { resolveWorkflowMethodKeys, settleSiteAuthenticationSession } from "@/lib/site-auth/assurance";
import { PHI_AUTH_SESSION_STATES, type PhiAuthSecondFactorMethodKey } from "@/lib/site-auth/contracts";
import { resolvePhiUserArea } from "@/lib/user-area";

export type AuthWorkflowSession = NonNullable<Awaited<ReturnType<typeof getSessionFromRequest>>>;

function readAuthWorkflowStateName(authState: number) {
  return authState === PHI_AUTH_SESSION_STATES.factorEnrollmentRequired
    ? "factor-enrollment-required"
    : authState === PHI_AUTH_SESSION_STATES.factorChallengeRequired
      ? "factor-challenge-required"
      : "complete";
}

/**
 * The workflow as the client renders it: the state, the second-factor methods it may use in that state
 * (`[]` once complete), whether a recovery code may stand in, and the preserved destination. Every answer
 * that carries a `workflow` builds it here, so none can leave a field out.
 */
export async function buildAuthWorkflow(input: {
  siteId: number;
  authState: number;
  methodKeys: readonly PhiAuthSecondFactorMethodKey[];
  next: string;
}) {
  return {
    state: readAuthWorkflowStateName(input.authState),
    methodKeys: input.methodKeys,
    recoveryCodes: (await getSiteAuthLimits(input.siteId)).recoveryCodes,
    next: input.next,
  } as const;
}

/** The workflow of a session that already exists, its methods asked afresh. */
export async function serializeAuthWorkflow(session: AuthWorkflowSession) {
  return buildAuthWorkflow({
    siteId: session.siteId,
    authState: session.authState,
    methodKeys: await resolveWorkflowMethodKeys({
      siteId: session.siteId,
      userId: session.userId,
      coreRoleFlags: session.coreRoleFlags,
      authState: session.authState,
    }),
    next: session.nextPath,
  });
}

export async function createCompletedAuthWorkflowResponse(input: {
  session: AuthWorkflowSession;
  methodKey: PhiAuthSecondFactorMethodKey | "recovery-code";
  recoveryCodes?: string[];
  /** Further fields the completing route answers with, beside `complete`, `area` and `next`. */
  extra?: Record<string, unknown>;
}) {
  const authorization = await getEffectiveUserSiteAuthorization(
    input.session.userId,
    input.session.siteId,
  );
  if (!authorization.enabled) {
    return NextResponse.json({ error: "Site access disabled." }, { status: 403 });
  }
  const settled = await settleSiteAuthenticationSession({
    sessionId: input.session.id,
    siteId: input.session.siteId,
    userId: input.session.userId,
    coreRoleFlags: authorization.coreRoleFlags,
    authMethodKeys: input.session.authMethodKeys,
    completedMethodKey: input.methodKey,
  });
  if (settled.state !== PHI_AUTH_SESSION_STATES.complete) {
    // The factor given does not meet the rule: the sign-in goes on with setting up one that does.
    return NextResponse.json({
      complete: false,
      workflow: await buildAuthWorkflow({
        siteId: input.session.siteId,
        authState: settled.state,
        methodKeys: settled.methodKeys,
        next: input.session.nextPath,
      }),
      ...(input.recoveryCodes ? { recoveryCodes: input.recoveryCodes } : {}),
      ...input.extra,
    });
  }
  await recordUserSiteLogin(input.session.userId, input.session.siteId);
  const area = resolvePhiUserArea({
    authenticated: true,
    roleClaims: authorization.roleClaims,
    accountFlags: input.session.accountFlags,
  });
  const response = NextResponse.json({
    complete: true,
    area,
    next: input.session.nextPath,
    ...(input.recoveryCodes ? { recoveryCodes: input.recoveryCodes } : {}),
    ...input.extra,
  });
  if (input.session.expiresAt) {
    setAreaCookie(response, area, new Date(input.session.expiresAt));
  }
  return response;
}
