import { NextRequest, NextResponse } from "next/server";

import { revokeOtherUserSessionsForSite } from "@/db/user-sessions";
import { logRuntimeEvent } from "@/lib/log";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";

export const dynamic = "force-dynamic";

/**
 * Ends every other live session of the signed-in account on this Site; the one asking stays signed in.
 * No body. Answers `{ revoked }`, the number of sessions ended.
 */
export async function POST(request: NextRequest) {
  const { site, session, error } = await requirePhisAuthSession(request);
  if (error) return error;
  const revoked = await revokeOtherUserSessionsForSite({
    userId: session.userId,
    siteId: session.siteId,
    exceptSessionId: session.id,
  });
  logRuntimeEvent("info", "auth.session.others_revoked", {
    message: "The account ended its other sessions on this Site.",
    siteKey: site.key,
    userId: session.userId,
    targetType: "session",
    targetId: session.id,
    meta: { revoked },
  });
  return NextResponse.json({ revoked });
}
