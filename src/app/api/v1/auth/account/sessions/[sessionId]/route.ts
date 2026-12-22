import { NextRequest, NextResponse } from "next/server";

import { revokeUserSessionForSite } from "@/db/user-sessions";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ sessionId: string }> };

export async function DELETE(request: NextRequest, context: Context) {
  const { session, error } = await requirePhisAuthSession(request);
  if (error) return error;
  const targetSessionId = (await context.params).sessionId;
  if (targetSessionId === session.id) {
    return NextResponse.json(
      { error: "Use logout to revoke the current session." },
      { status: 409 },
    );
  }
  const revoked = await revokeUserSessionForSite({
    sessionId: targetSessionId,
    userId: session.userId,
    siteId: session.siteId,
  });
  if (!revoked) {
    return NextResponse.json({ error: "Active session not found." }, { status: 404 });
  }
  return NextResponse.json({});
}
