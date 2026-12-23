import { NextRequest, NextResponse } from "next/server";

import { resetPhiSecondFactor } from "@/db/second-factor-reset.mts";
import { getUserSiteMembership } from "@/db/user-site-memberships";
import { getPool } from "@/lib/db";
import { requireSiteAdminOnlyApiContext } from "@/lib/guards/site-admin-api";
import { parseStrictPositiveInt } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";

export const dynamic = "force-dynamic";

/**
 * Resets the second factor of one of the Site's users (`?userId=`), for the Site Admin: their authenticator
 * apps, passkeys and recovery codes on this Site are removed and their sessions here end. Never one's own
 * account. Answers `{ userId, removedFactors, endedSessions }`.
 */
export async function DELETE(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) {
    return error;
  }
  const userId = parseStrictPositiveInt(new URL(request.url).searchParams.get("userId"));
  if (!userId) {
    return NextResponse.json({ error: "Missing userId." }, { status: 400 });
  }
  if (userId === context.session.userId) {
    return NextResponse.json(
      { error: "Your own second factor cannot be reset here." },
      { status: 403 },
    );
  }
  if (!(await getUserSiteMembership(userId, context.site.id))) {
    return NextResponse.json({ error: "User not found." }, { status: 404 });
  }
  const result = await resetPhiSecondFactor(getPool(), { userId, siteId: context.site.id });
  logRuntimeEvent("info", "auth.second_factor.reset", {
    message: "A Site Admin reset a user's second factor.",
    siteKey: context.site.key,
    userId: context.session.userId,
    targetType: "user",
    targetId: userId,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: result,
  });
  return NextResponse.json({ userId, ...result });
}
