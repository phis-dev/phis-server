import { NextRequest, NextResponse } from "next/server";

import { getSessionFromRequest } from "@/db/user-sessions";
import { requirePhisAuthRequest } from "@/lib/site-auth/auth-request";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import { serializeAuthWorkflow } from "@/lib/site-auth/workflow";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const { site, error } = await requirePhisAuthRequest(request);
  if (error) return error;
  const session = await getSessionFromRequest(request, site.id, {
    allowIncomplete: true,
    allowPasswordChangeRequired: true,
  });
  if (!session) {
    return NextResponse.json({ authenticated: false }, { status: 401 });
  }
  return NextResponse.json({
    authenticated: session.authState === PHI_AUTH_SESSION_STATES.complete,
    workflow: await serializeAuthWorkflow(session),
  });
}
