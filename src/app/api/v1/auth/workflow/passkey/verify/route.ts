import { NextRequest, NextResponse } from "next/server";

import { getSessionFromRequest } from "@/db/user-sessions";
import { verifyCsrfRequest } from "@/lib/auth";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { toPhiRecord } from "@/lib/helpers/record";
import { logRuntimeEvent } from "@/lib/log";
import { resolveWorkflowMethodKeys } from "@/lib/site-auth/assurance";
import { checkAuthAttemptLimit, tooManyAttemptsResponse } from "@/lib/site-auth/attempt-limit";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import {
  PASSKEY_METHOD_DISABLED_RESPONSE,
  PasskeyError,
  passkeyErrorResponse,
} from "@/lib/site-auth/passkey-responses";
import { verifyPasskeyAuthentication } from "@/lib/site-auth/passkeys";
import { createCompletedAuthWorkflowResponse } from "@/lib/site-auth/workflow";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";

export const dynamic = "force-dynamic";

/**
 * Answers the second-factor challenge with a passkey: `{ response }`, the browser's
 * `AuthenticationResponseJSON`. Completes the sign-in as `workflow/verify` does: `{ complete: true,
 * area, next }`. Refusals carry a `code` (`invalid_response`, `challenge_invalid`, `credential_unknown`,
 * `relying_party_changed`, `verification_failed`).
 */
export async function POST(request: NextRequest) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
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
  // The same budget as a code: one per session, whichever method is tried.
  const retryAfter = await checkAuthAttemptLimit(request, [`verify:${session.id}`]);
  if (retryAfter !== null) {
    return tooManyAttemptsResponse(retryAfter);
  }
  if (!(await resolveWorkflowMethodKeys(session)).includes("passkey")) {
    return NextResponse.json(PASSKEY_METHOD_DISABLED_RESPONSE, { status: 403 });
  }
  const body = toPhiRecord(await request.json().catch(() => null));
  try {
    await verifyPasskeyAuthentication({
      site: siteContext.site,
      ceremony: "second-factor",
      response: body.response,
      session,
    });
  } catch (error) {
    if (!(error instanceof PasskeyError)) throw error;
    logRuntimeEvent("warn", "auth.passkey.second_factor_failed", {
      message: "Passkey second factor refused.",
      siteKey: siteContext.site.key,
      userId: session.userId,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { reason: error.code, detail: error.detail ?? null },
    });
    return passkeyErrorResponse(error);
  }
  return createCompletedAuthWorkflowResponse({ session, methodKey: "passkey" });
}
