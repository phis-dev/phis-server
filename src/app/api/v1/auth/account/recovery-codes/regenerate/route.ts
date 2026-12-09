import { NextRequest, NextResponse } from "next/server";

import { regenerateRecoveryCodes } from "@/db/user-auth-factors";
import { getSessionFromRequest } from "@/db/user-sessions";
import { verifyCsrfRequest } from "@/lib/auth";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { logRuntimeEvent } from "@/lib/log";
import {
  checkAuthAttemptLimit,
  RECOVERY_CODE_REGENERATIONS_PER_MINUTE,
  tooManyAttemptsResponse,
} from "@/lib/site-auth/attempt-limit";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";

export const dynamic = "force-dynamic";

/**
 * Replaces the signed-in account's recovery codes on this Site with ten new ones. No body. Answers
 * `{ recoveryCodes: string[] }` in position order (the first is code 1), shown once and never again;
 * every earlier code, used or not, stops working in the same transaction. Only for a complete session of a
 * person with a confirmed second factor (an authenticator app, or a passkey of the Site's host):
 * `409` with `code` `second_factor_required` otherwise. `429 too_many_attempts` (with `Retry-After`) past
 * five a minute per session and per account.
 */
export async function POST(request: NextRequest) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) return guardError;
  const siteContext = await requireSiteFromExplicitKeyRequest(request);
  if (siteContext.error || !siteContext.site) return siteContext.error;
  if (!verifyCsrfRequest(request)) {
    return NextResponse.json({ error: "Invalid CSRF token." }, { status: 403 });
  }
  const session = await getSessionFromRequest(request, siteContext.site.id);
  if (!session) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  const retryAfter = await checkAuthAttemptLimit(
    request,
    [`recovery-codes:${session.id}`, `recovery-codes:${session.siteId}:${session.userId}`],
    RECOVERY_CODE_REGENERATIONS_PER_MINUTE,
  );
  if (retryAfter !== null) {
    return tooManyAttemptsResponse(retryAfter);
  }
  const recoveryCodes = await regenerateRecoveryCodes({ userId: session.userId, siteId: session.siteId });
  if (!recoveryCodes) {
    return NextResponse.json(
      { code: "second_factor_required", error: "Recovery codes need an authenticator app or a passkey first." },
      { status: 409 },
    );
  }
  logRuntimeEvent("info", "auth.recovery_codes.regenerated", {
    message: "The account replaced its recovery codes.",
    siteKey: siteContext.site.key,
    userId: session.userId,
    targetType: "session",
    targetId: session.id,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { count: recoveryCodes.length },
  });
  return NextResponse.json({ recoveryCodes });
}
