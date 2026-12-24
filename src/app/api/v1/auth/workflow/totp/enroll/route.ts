import { NextRequest, NextResponse } from "next/server";

import { getUserAccountById } from "@/db/user-accounts";
import { createPendingTotpFactor } from "@/db/user-auth-factors";
import { isSecondFactorMethodEnabled, pendingSessionMayEnrollFactor } from "@/lib/site-auth/assurance";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";
import { PHI_AUTH_SESSION_STATES, TOTP_METHOD_DISABLED_RESPONSE } from "@/lib/site-auth/contracts";
import { refusePhiEnrollmentWithoutProof } from "@/lib/site-auth/enrollment-proof";
import { buildTotpUri } from "@/lib/site-auth/totp";

export const dynamic = "force-dynamic";

/**
 * Starts enrolling an authenticator app. The body is the proof (`refusePhiEnrollmentWithoutProof`):
 * `{ password }` or `{ factor }`, `{}` where none is asked (`403 proof_required` names what counts).
 * Answers `{ factorId, manualKey, otpauthUri }`; the app counts once `confirm` accepted a code of it.
 */
export async function POST(request: NextRequest) {
  const { site, session, error } = await requirePhisAuthSession(request, {
    allowIncomplete: true,
    allowPasswordChangeRequired: true,
  });
  if (error) return error;
  if (session.authState !== PHI_AUTH_SESSION_STATES.complete && !(await pendingSessionMayEnrollFactor(session))) {
    return NextResponse.json({ error: "TOTP enrollment is not available in this workflow." }, { status: 409 });
  }
  if (session.authState !== PHI_AUTH_SESSION_STATES.complete && !(await isSecondFactorMethodEnabled(session.siteId, "totp"))) {
    return NextResponse.json(TOTP_METHOD_DISABLED_RESPONSE, { status: 403 });
  }
  // Here and not at `confirm`, which needs the secret only this answer carries.
  const unproven = await refusePhiEnrollmentWithoutProof(request, site, session);
  if (unproven) return unproven;
  const user = await getUserAccountById(session.userId);
  if (!user) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  const factor = await createPendingTotpFactor({
    userId: session.userId,
    siteId: session.siteId,
  });
  return NextResponse.json({
    factorId: factor.id,
    manualKey: factor.manualKey,
    otpauthUri: buildTotpUri({
      manualKey: factor.manualKey,
      issuer: site.name,
      // The address the person signs in with, so the authenticator app lists the account by a name they recognise.
      accountName: user.emailNormalized,
    }),
  });
}
