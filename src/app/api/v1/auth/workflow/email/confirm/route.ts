import { NextRequest, NextResponse } from "next/server";

import { PHI_AUTH_EMAIL_CODE_PURPOSES } from "@/db/auth-email-codes";
import { confirmEmailCodeFactor } from "@/db/user-auth-factors";
import { revokeOtherPendingUserSessionsForSite } from "@/db/user-sessions";
import { toPhiRecord } from "@/lib/helpers/record";
import { logRuntimeEvent } from "@/lib/log";
import {
  isSecondFactorMethodEnabled,
  pendingSessionMayEnrollFactor,
  resolveWorkflowMethodKeys,
} from "@/lib/site-auth/assurance";
import { checkSecondFactorAttemptLimit, tooManyAttemptsResponse } from "@/lib/site-auth/attempt-limit";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";
import {
  EMAIL_CODE_METHOD_DISABLED_RESPONSE,
  EMAIL_CODE_NOT_AVAILABLE_RESPONSE,
  PHI_AUTH_SESSION_STATES,
} from "@/lib/site-auth/contracts";
import { checkPhiEmailCode, phiEmailCodeSpentResponse } from "@/lib/site-auth/email-code";
import { createCompletedAuthWorkflowResponse } from "@/lib/site-auth/workflow";

export const dynamic = "force-dynamic";

/**
 * Turns the e-mail code on with the code `enroll` sent: `{ code }`. Answers `{ complete: false,
 * recoveryCodes? }` for a signed-in account; for a sign-in that had to enroll a second factor the sign-in
 * completes with it, `{ complete: true, area, next, recoveryCodes? }`. Refusals as `workflow/verify`'s for
 * `email-otp`.
 */
export async function POST(request: NextRequest) {
  const { site, session, error } = await requirePhisAuthSession(request, {
    allowIncomplete: true,
    allowPasswordChangeRequired: true,
  });
  if (error) return error;
  if (!(await isSecondFactorMethodEnabled(session.siteId, "email-otp"))) {
    return NextResponse.json(EMAIL_CODE_METHOD_DISABLED_RESPONSE, { status: 403 });
  }
  const enrolling = session.authState !== PHI_AUTH_SESSION_STATES.complete;
  if (
    enrolling &&
    !(await pendingSessionMayEnrollFactor(session) &&
      (await resolveWorkflowMethodKeys(session)).includes("email-otp"))
  ) {
    return NextResponse.json(EMAIL_CODE_NOT_AVAILABLE_RESPONSE, { status: 409 });
  }
  const retryAfter = await checkSecondFactorAttemptLimit(session, "email-otp");
  if (retryAfter !== null) {
    return tooManyAttemptsResponse(retryAfter);
  }
  const body = toPhiRecord(await request.json().catch(() => null));
  const checked = await checkPhiEmailCode({
    session,
    purpose: PHI_AUTH_EMAIL_CODE_PURPOSES.enrolment,
    code: body.code,
  });
  if (!checked.ok) return checked.response;
  const confirmed = await confirmEmailCodeFactor({
    codeId: checked.codeId,
    userId: session.userId,
    siteId: session.siteId,
  });
  if (!confirmed) return phiEmailCodeSpentResponse();
  if (confirmed.added) {
    logRuntimeEvent("info", "auth.email_code.enabled", {
      message: "The account turned the email code on.",
      siteKey: site.key,
      userId: session.userId,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { recoveryCodesIssued: confirmed.recoveryCodes !== null },
    });
  }
  // A sign-in still waiting elsewhere was begun before this factor existed.
  await revokeOtherPendingUserSessionsForSite({
    userId: session.userId,
    siteId: session.siteId,
    exceptSessionId: session.id,
  });
  const recoveryCodes = confirmed.recoveryCodes ? { recoveryCodes: confirmed.recoveryCodes } : {};
  if (enrolling) {
    return createCompletedAuthWorkflowResponse({ session, methodKey: "email-otp", ...recoveryCodes });
  }
  return NextResponse.json({ complete: false, ...recoveryCodes });
}
