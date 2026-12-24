import { NextRequest, NextResponse } from "next/server";

import { getSiteAuthLimits } from "@/db/site-auth";
import { regenerateRecoveryCodes } from "@/db/user-auth-factors";
import { logRuntimeEvent } from "@/lib/log";
import {
  checkAuthAttemptLimit,
  RECOVERY_CODE_REGENERATIONS_PER_MINUTE,
  tooManyAttemptsResponse,
} from "@/lib/site-auth/attempt-limit";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";
import { RECOVERY_CODES_DISABLED_RESPONSE } from "@/lib/site-auth/contracts";
import { refusePhiEnrollmentWithoutProof } from "@/lib/site-auth/enrollment-proof";

export const dynamic = "force-dynamic";

/**
 * Replaces the signed-in account's recovery codes on this Site with ten new ones, which stand in for the
 * second factor, so the body is the proof a new factor needs (`refusePhiEnrollmentWithoutProof`):
 * `{ password }` or `{ factor }`. Answers
 * `{ recoveryCodes: string[] }` in position order (the first is code 1), shown once and never again;
 * every earlier code, used or not, stops working in the same transaction. Only for a complete session of a
 * person with a confirmed second factor (an authenticator app, a passkey of the Site's host or the e-mail
 * code):
 * `409` with `code` `second_factor_required` otherwise, `403` `recovery_codes_disabled` where the Site has them off. `429 too_many_attempts` (with `Retry-After`) past
 * five a minute per session and per account.
 */
export async function POST(request: NextRequest) {
  const { site, session, error } = await requirePhisAuthSession(request);
  if (error) return error;
  const retryAfter = await checkAuthAttemptLimit(
    [`recovery-codes:${session.id}`, `recovery-codes:${session.siteId}:${session.userId}`],
    RECOVERY_CODE_REGENERATIONS_PER_MINUTE,
  );
  if (retryAfter !== null) {
    return tooManyAttemptsResponse(retryAfter);
  }
  if (!(await getSiteAuthLimits(site.id)).recoveryCodes) {
    return NextResponse.json(RECOVERY_CODES_DISABLED_RESPONSE, { status: 403 });
  }
  const unproven = await refusePhiEnrollmentWithoutProof(request, site, session);
  if (unproven) return unproven;
  const recoveryCodes = await regenerateRecoveryCodes({ userId: session.userId, siteId: session.siteId });
  if (!recoveryCodes) {
    return NextResponse.json(
      { code: "second_factor_required", error: "Recovery codes need a second factor first." },
      { status: 409 },
    );
  }
  logRuntimeEvent("info", "auth.recovery_codes.regenerated", {
    message: "The account replaced its recovery codes.",
    siteKey: site.key,
    userId: session.userId,
    targetType: "session",
    targetId: session.id,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { count: recoveryCodes.length },
  });
  return NextResponse.json({ recoveryCodes });
}
