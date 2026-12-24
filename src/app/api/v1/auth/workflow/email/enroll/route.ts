import { NextRequest, NextResponse } from "next/server";

import { PHI_AUTH_EMAIL_CODE_PURPOSES } from "@/db/auth-email-codes";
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
import { refusePhiEnrollmentWithoutProof } from "@/lib/site-auth/enrollment-proof";

export const dynamic = "force-dynamic";

/**
 * Starts turning the e-mail code on. The body is the proof, as for `workflow/totp/enroll`. Sends a code to
 * the account's address and answers as `workflow/email/send`; the factor counts once `confirm` accepted it.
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
  if (
    session.authState !== PHI_AUTH_SESSION_STATES.complete &&
    !(await pendingSessionMayEnrollFactor(session) &&
      (await resolveWorkflowMethodKeys(session)).includes("email-otp"))
  ) {
    return NextResponse.json(EMAIL_CODE_NOT_AVAILABLE_RESPONSE, { status: 409 });
  }
  const unproven = await refusePhiEnrollmentWithoutProof(request, site, session);
  if (unproven) return unproven;
  return sendPhiEmailCode({
    request,
    site,
    session,
    purpose: PHI_AUTH_EMAIL_CODE_PURPOSES.enrolment,
    resend: false,
  });
}
