import { NextRequest, NextResponse } from "next/server";

import { confirmPendingTotpFactor } from "@/db/user-auth-factors";
import { revokeOtherPendingUserSessionsForSite } from "@/db/user-sessions";
import { pendingSessionMayEnrollFactor } from "@/lib/site-auth/assurance";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import { createCompletedAuthWorkflowResponse } from "@/lib/site-auth/workflow";
import { toPhiRecord } from "@/lib/helpers/record";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const { session, error } = await requirePhisAuthSession(request, {
    allowIncomplete: true,
    allowPasswordChangeRequired: true,
  });
  if (error) return error;
  if (session.authState !== PHI_AUTH_SESSION_STATES.complete && !(await pendingSessionMayEnrollFactor(session))) {
    return NextResponse.json({ error: "TOTP enrollment is not available in this workflow." }, { status: 409 });
  }
  let body: Record<string, unknown>;
  try { body = toPhiRecord(await request.json()); } catch { body = {}; }
  const factorId = typeof body.factorId === "string" ? body.factorId : "";
  const confirmed = await confirmPendingTotpFactor({
    factorId,
    userId: session.userId,
    siteId: session.siteId,
    code: body.code,
  });
  if (!confirmed) {
    return NextResponse.json({ error: "Invalid authenticator code." }, { status: 400 });
  }
  // A sign-in still waiting elsewhere was begun before this factor existed.
  await revokeOtherPendingUserSessionsForSite({
    userId: session.userId,
    siteId: session.siteId,
    exceptSessionId: session.id,
  });
  if (session.authState === PHI_AUTH_SESSION_STATES.factorEnrollmentRequired) {
    return createCompletedAuthWorkflowResponse({
      session,
      methodKey: "totp",
      ...(confirmed.recoveryCodes ? { recoveryCodes: confirmed.recoveryCodes } : {}),
    });
  }
  return NextResponse.json({
    complete: false,
    ...(confirmed.recoveryCodes ? { recoveryCodes: confirmed.recoveryCodes } : {}),
  });
}
