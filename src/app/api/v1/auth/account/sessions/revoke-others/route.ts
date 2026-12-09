import { NextRequest, NextResponse } from "next/server";

import { getSessionFromRequest, revokeOtherUserSessionsForSite } from "@/db/user-sessions";
import { verifyCsrfRequest } from "@/lib/auth";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { logRuntimeEvent } from "@/lib/log";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";

export const dynamic = "force-dynamic";

/**
 * Ends every other live session of the signed-in account on this Site; the one asking stays signed in.
 * No body. Answers `{ revoked }`, the number of sessions ended.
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
  const revoked = await revokeOtherUserSessionsForSite({
    userId: session.userId,
    siteId: session.siteId,
    exceptSessionId: session.id,
  });
  logRuntimeEvent("info", "auth.session.others_revoked", {
    message: "The account ended its other sessions on this Site.",
    siteKey: siteContext.site.key,
    userId: session.userId,
    targetType: "session",
    targetId: session.id,
    meta: { revoked },
  });
  return NextResponse.json({ revoked });
}
