import { NextRequest, NextResponse } from "next/server";

import { getSessionFromRequest, revokeOtherPendingUserSessionsForSite } from "@/db/user-sessions";
import { verifyCsrfRequest } from "@/lib/auth";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { toPhiRecord } from "@/lib/helpers/record";
import { logRuntimeEvent } from "@/lib/log";
import { pendingSessionMayEnrollFactor, resolveWorkflowMethodKeys } from "@/lib/site-auth/assurance";
import { PHI_AUTH_SESSION_STATES, PHI_CORE_AUTH_METHODS } from "@/lib/site-auth/contracts";
import {
  PASSKEY_METHOD_DISABLED_RESPONSE,
  PasskeyError,
  passkeyErrorResponse,
} from "@/lib/site-auth/passkey-responses";
import { normalizePasskeyLabel, verifyPasskeyRegistration } from "@/lib/site-auth/passkeys";
import { createCompletedAuthWorkflowResponse } from "@/lib/site-auth/workflow";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";

export const dynamic = "force-dynamic";

/**
 * Finishes a passkey registration: `{ response, label? }`, `response` being the browser's
 * `RegistrationResponseJSON` and `label` the name to show (default "Passkey"). Answers
 * `{ complete: false, passkey }` for a signed-in account; for a sign-in that had to enroll a second
 * factor the sign-in completes with it: `{ complete: true, area, next, passkey }`. The person's first
 * passkey brings recovery codes where they have none left: then the answer also carries
 * `recoveryCodes: string[]`, shown once and never again. Refusals carry a
 * `code` (`invalid_response`, `challenge_invalid`, `credential_exists`, `verification_failed`).
 */
export async function POST(request: NextRequest) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) return guardError;
  const siteContext = await requireSiteFromExplicitKeyRequest(request);
  if (siteContext.error || !siteContext.site) return siteContext.error;
  if (!verifyCsrfRequest(request)) {
    return NextResponse.json({ error: "Invalid CSRF token." }, { status: 403 });
  }
  const site = siteContext.site;
  const session = await getSessionFromRequest(request, site.id, { allowIncomplete: true });
  if (
    !session ||
    (session.authState !== PHI_AUTH_SESSION_STATES.complete &&
      session.authState !== PHI_AUTH_SESSION_STATES.factorEnrollmentRequired)
  ) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  const enrolling = session.authState === PHI_AUTH_SESSION_STATES.factorEnrollmentRequired;
  if (enrolling && !(await pendingSessionMayEnrollFactor(session))) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  if (enrolling && !(await resolveWorkflowMethodKeys(session)).includes("passkey")) {
    return NextResponse.json(PASSKEY_METHOD_DISABLED_RESPONSE, { status: 403 });
  }
  const body = toPhiRecord(await request.json().catch(() => null));
  const label = body.label == null ? PHI_CORE_AUTH_METHODS.passkey.label : normalizePasskeyLabel(body.label);
  if (!label) {
    return NextResponse.json({ error: "label must be 1 to 128 characters." }, { status: 400 });
  }
  let registered;
  try {
    registered = await verifyPasskeyRegistration({ site, session, response: body.response, label });
  } catch (error) {
    if (!(error instanceof PasskeyError)) throw error;
    logRuntimeEvent("warn", "auth.passkey.register_failed", {
      message: "Passkey registration refused.",
      siteKey: site.key,
      userId: session.userId,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { reason: error.code, detail: error.detail ?? null },
    });
    return passkeyErrorResponse(error);
  }
  const { passkey, recoveryCodes } = registered;
  logRuntimeEvent("info", "auth.passkey.registered", {
    message: "Passkey registered.",
    siteKey: site.key,
    userId: session.userId,
    targetType: "auth_factor",
    targetId: passkey.id,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { recoveryCodesIssued: recoveryCodes !== null },
  });
  // A sign-in still waiting elsewhere was begun before this factor existed.
  await revokeOtherPendingUserSessionsForSite({
    userId: session.userId,
    siteId: session.siteId,
    exceptSessionId: session.id,
  });
  if (enrolling) {
    return createCompletedAuthWorkflowResponse({
      session,
      methodKey: "passkey",
      ...(recoveryCodes ? { recoveryCodes } : {}),
      extra: { passkey },
    });
  }
  return NextResponse.json({ complete: false, passkey, ...(recoveryCodes ? { recoveryCodes } : {}) });
}
