import { NextRequest, NextResponse } from "next/server";

import { deleteAuthEmailCode, PHI_AUTH_EMAIL_CODE_PURPOSES } from "@/db/auth-email-codes";
import { getSiteAuthLimits } from "@/db/site-auth";
import { consumeRecoveryCode, recordEmailCodeFactorUse, verifyConfirmedTotpFactor } from "@/db/user-auth-factors";
import { getSessionFromRequest } from "@/db/user-sessions";
import { checkSecondFactorAttemptLimit, tooManyAttemptsResponse } from "@/lib/site-auth/attempt-limit";
import { isSecondFactorMethodEnabled, resolveWorkflowMethodKeys } from "@/lib/site-auth/assurance";
import { requirePhisAuthRequest } from "@/lib/site-auth/auth-request";
import {
  EMAIL_CODE_METHOD_DISABLED_RESPONSE,
  EMAIL_CODE_NOT_AVAILABLE_RESPONSE,
  PHI_AUTH_SESSION_STATES,
  RECOVERY_CODES_DISABLED_RESPONSE,
  TOTP_METHOD_DISABLED_RESPONSE,
} from "@/lib/site-auth/contracts";
import { checkPhiEmailCode, phiEmailCodeSpentResponse } from "@/lib/site-auth/email-code";
import { createCompletedAuthWorkflowResponse } from "@/lib/site-auth/workflow";
import { toPhiRecord } from "@/lib/helpers/record";

export const dynamic = "force-dynamic";

/**
 * Answers a second-factor challenge with a code: `{ methodKey: "totp" | "recovery-code" | "email-otp",
 * code }`, anything else `400 unknown_method`. Answers `{ complete: true, area, next }`, or
 * `{ complete: false, workflow }` where the factor does not meet the rule and one that does must be set up.
 */
export async function POST(request: NextRequest) {
  const { site, error } = await requirePhisAuthRequest(request);
  if (error) return error;
  const session = await getSessionFromRequest(request, site.id, {
    allowIncomplete: true,
    allowPasswordChangeRequired: true,
  });
  if (!session || session.authState !== PHI_AUTH_SESSION_STATES.factorChallengeRequired) {
    return NextResponse.json({ error: "Factor challenge required." }, { status: 409 });
  }
  let body: Record<string, unknown>;
  try { body = toPhiRecord(await request.json()); } catch { body = {}; }
  const methodKey = body.methodKey;
  if (methodKey !== "totp" && methodKey !== "recovery-code" && methodKey !== "email-otp") {
    return NextResponse.json({ code: "unknown_method", error: "Unknown sign-in method." }, { status: 400 });
  }
  // Six digits at the speed of the wire is an hour's work; a few a minute and an hour is not.
  const retryAfter = await checkSecondFactorAttemptLimit(session, methodKey);
  if (retryAfter !== null) {
    return tooManyAttemptsResponse(retryAfter);
  }
  if (methodKey === "recovery-code" && !(await getSiteAuthLimits(session.siteId)).recoveryCodes) {
    return NextResponse.json(RECOVERY_CODES_DISABLED_RESPONSE, { status: 403 });
  }
  // A recovery code stands in for whichever factor was lost; the others count only where the Site has them on.
  if (
    methodKey === "totp" && !(await isSecondFactorMethodEnabled(session.siteId, "totp")) &&
    !(await resolveWorkflowMethodKeys(session)).includes("totp")
  ) {
    return NextResponse.json(TOTP_METHOD_DISABLED_RESPONSE, { status: 403 });
  }
  if (methodKey === "email-otp") {
    // Asked only where the account has no authenticator app and no passkey to give.
    if (!(await resolveWorkflowMethodKeys(session)).includes("email-otp")) {
      return (await isSecondFactorMethodEnabled(session.siteId, "email-otp"))
        ? NextResponse.json(EMAIL_CODE_NOT_AVAILABLE_RESPONSE, { status: 409 })
        : NextResponse.json(EMAIL_CODE_METHOD_DISABLED_RESPONSE, { status: 403 });
    }
    const checked = await checkPhiEmailCode({
      session,
      purpose: PHI_AUTH_EMAIL_CODE_PURPOSES.signIn,
      code: body.code,
    });
    if (!checked.ok) return checked.response;
    if (!(await deleteAuthEmailCode(checked.codeId))) return phiEmailCodeSpentResponse();
    await recordEmailCodeFactorUse(session.userId, session.siteId);
    return createCompletedAuthWorkflowResponse({ session, methodKey });
  }
  const valid = methodKey === "recovery-code"
    ? await consumeRecoveryCode({ userId: session.userId, siteId: session.siteId, code: body.code })
    : await verifyConfirmedTotpFactor({ userId: session.userId, siteId: session.siteId, code: body.code });
  if (!valid) {
    return NextResponse.json({ error: "Invalid authentication code." }, { status: 400 });
  }
  return createCompletedAuthWorkflowResponse({ session, methodKey });
}
