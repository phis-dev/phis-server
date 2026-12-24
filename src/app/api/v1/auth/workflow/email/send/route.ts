import { NextRequest, NextResponse } from "next/server";

import { PHI_AUTH_EMAIL_CODE_PURPOSES } from "@/db/auth-email-codes";
import { isPhiRecord } from "@/lib/helpers/record";
import {
  isSecondFactorMethodEnabled,
  pendingSessionMayEnrollFactor,
  resolveWorkflowMethodKeys,
} from "@/lib/site-auth/assurance";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";
import {
  EMAIL_CODE_METHOD_DISABLED_RESPONSE,
  EMAIL_CODE_NOT_AVAILABLE_RESPONSE,
  PHI_AUTH_SESSION_STATES,
} from "@/lib/site-auth/contracts";
import { sendPhiEmailCode } from "@/lib/site-auth/email-code";

export const dynamic = "force-dynamic";

type Purpose = "sign-in" | "enrolment" | "proof";

function readBody(value: unknown): { purpose: Purpose; resend: boolean } | null {
  if (!isPhiRecord(value) || Object.keys(value).length !== 2) return null;
  const { purpose, resend } = value;
  return (purpose === "sign-in" || purpose === "enrolment" || purpose === "proof") && typeof resend === "boolean"
    ? { purpose, resend }
    : null;
}

/**
 * Sends the session an e-mail code: `{ purpose: "sign-in" | "enrolment" | "proof", resend }`, nothing else.
 * `resend: false` answers a live code, one whose mail went out, without a second mail; while a mail is still
 * being sent every request is `429` with the wait. Answers `{ sentTo, expiresAt, resendAfter }`
 * (`sentTo` masked, `resendAfter` in seconds). `sign-in` for a challenge that asks for `email-otp`;
 * `enrolment` for a session `workflow/email/enroll` started one for; `proof` is refused.
 * `400 invalid_email_code_request`, `403 method_disabled`, `409 email_code_not_available`,
 * `429 too_many_attempts` (with `Retry-After`), `503 email_code_not_sent`.
 */
export async function POST(request: NextRequest) {
  const { site, session, error } = await requirePhisAuthSession(request, {
    allowIncomplete: true,
    allowPasswordChangeRequired: true,
  });
  if (error) return error;
  const body = readBody(await request.json().catch(() => null));
  if (!body) {
    return NextResponse.json(
      { code: "invalid_email_code_request", error: "Send `purpose` and `resend`, and nothing else." },
      { status: 400 },
    );
  }
  const asked = async () => (await resolveWorkflowMethodKeys(session)).includes("email-otp");
  // A challenge asks for the code even while the Site has it off, where it is the way to set up another factor.
  const signIn = body.purpose === "sign-in" &&
    session.authState === PHI_AUTH_SESSION_STATES.factorChallengeRequired && await asked();
  if (!signIn && !(await isSecondFactorMethodEnabled(session.siteId, "email-otp"))) {
    return NextResponse.json(EMAIL_CODE_METHOD_DISABLED_RESPONSE, { status: 403 });
  }
  const allowed = body.purpose === "sign-in"
    ? signIn
    : body.purpose === "enrolment" && (
      session.authState === PHI_AUTH_SESSION_STATES.complete ||
      (await pendingSessionMayEnrollFactor(session) && await asked())
    );
  if (!allowed) {
    return NextResponse.json(EMAIL_CODE_NOT_AVAILABLE_RESPONSE, { status: 409 });
  }
  return sendPhiEmailCode({
    request,
    site,
    session,
    purpose: body.purpose === "sign-in" ? PHI_AUTH_EMAIL_CODE_PURPOSES.signIn : PHI_AUTH_EMAIL_CODE_PURPOSES.enrolment,
    resend: body.resend,
    onlyExisting: body.purpose === "enrolment",
  });
}
