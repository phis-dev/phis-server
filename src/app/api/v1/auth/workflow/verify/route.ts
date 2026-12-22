import { NextRequest, NextResponse } from "next/server";

import { consumeRecoveryCode, verifyConfirmedTotpFactor } from "@/db/user-auth-factors";
import { getSessionFromRequest } from "@/db/user-sessions";
import { verifyCsrfRequest } from "@/lib/auth";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { checkSecondFactorAttemptLimit, tooManyAttemptsResponse } from "@/lib/site-auth/attempt-limit";
import { isSecondFactorMethodEnabled } from "@/lib/site-auth/assurance";
import { PHI_AUTH_SESSION_STATES, TOTP_METHOD_DISABLED_RESPONSE } from "@/lib/site-auth/contracts";
import { createCompletedAuthWorkflowResponse } from "@/lib/site-auth/workflow";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";
import { toPhiRecord } from "@/lib/helpers/record";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) return guardError;
  const siteContext = await requireSiteFromExplicitKeyRequest(request);
  if (siteContext.error || !siteContext.site) return siteContext.error;
  if (!verifyCsrfRequest(request)) {
    return NextResponse.json({ error: "Invalid CSRF token." }, { status: 403 });
  }
  const session = await getSessionFromRequest(request, siteContext.site.id, {
    allowIncomplete: true,
    allowPasswordChangeRequired: true,
  });
  if (!session || session.authState !== PHI_AUTH_SESSION_STATES.factorChallengeRequired) {
    return NextResponse.json({ error: "Factor challenge required." }, { status: 409 });
  }
  // Six digits at the speed of the wire is an hour's work; a few a minute and an hour is not.
  const retryAfter = await checkSecondFactorAttemptLimit(session);
  if (retryAfter !== null) {
    return tooManyAttemptsResponse(retryAfter);
  }
  let body: Record<string, unknown>;
  try { body = toPhiRecord(await request.json()); } catch { body = {}; }
  const methodKey = body.methodKey === "recovery-code" ? "recovery-code" : "totp";
  // A recovery code stands in for whichever factor was lost; a TOTP code counts only where the Site has it on.
  if (methodKey === "totp" && !(await isSecondFactorMethodEnabled(session.siteId, "totp"))) {
    return NextResponse.json(TOTP_METHOD_DISABLED_RESPONSE, { status: 403 });
  }
  const valid = methodKey === "recovery-code"
    ? await consumeRecoveryCode({ userId: session.userId, siteId: session.siteId, code: body.code })
    : await verifyConfirmedTotpFactor({ userId: session.userId, siteId: session.siteId, code: body.code });
  if (!valid) {
    return NextResponse.json({ error: "Invalid authentication code." }, { status: 400 });
  }
  return createCompletedAuthWorkflowResponse({ session, methodKey });
}
