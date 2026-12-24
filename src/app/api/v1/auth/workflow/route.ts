import { NextRequest, NextResponse } from "next/server";

import { getSessionFromRequest, hasLapsedSignInFromRequest } from "@/db/user-sessions";
import { requirePhisAuthRequest } from "@/lib/site-auth/auth-request";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import { serializeAuthWorkflow } from "@/lib/site-auth/workflow";

export const dynamic = "force-dynamic";

/**
 * The request's sign-in workflow: `{ authenticated, workflow }` for a signed-in or waiting session, else
 * `401 { authenticated: false }`. The holder of a sign-in that waited too long for its second factor is
 * answered `401 { authenticated: false, code: "sign_in_lapsed" }`. Reads only; sends no mail.
 */
export async function GET(request: NextRequest) {
  const { site, error } = await requirePhisAuthRequest(request);
  if (error) return error;
  const session = await getSessionFromRequest(request, site.id, {
    allowIncomplete: true,
    allowPasswordChangeRequired: true,
  });
  if (!session) {
    return NextResponse.json(
      (await hasLapsedSignInFromRequest(request, site.id))
        ? { authenticated: false, code: "sign_in_lapsed" }
        : { authenticated: false },
      { status: 401 },
    );
  }
  return NextResponse.json({
    authenticated: session.authState === PHI_AUTH_SESSION_STATES.complete,
    workflow: await serializeAuthWorkflow(session),
  });
}
