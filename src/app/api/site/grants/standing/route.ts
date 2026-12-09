import { NextResponse, type NextRequest } from "next/server";

import { projectPhiUserStanding } from "@/lib/addons/ladders";
import { readPhiLadderStandingRows, readPhiTeamCoreRoleRows } from "@/db/ladder-grants.mts";
import { getUserSiteMembership } from "@/db/user-site-memberships";
import { phiGrantRefusalResponse, requirePhiGrantContext } from "@/lib/grants-api";
import { canPhiViewerAccess, PHI_ACCESS_SITE_MAINTENANCE } from "@/lib/authorization";
import { getPool } from "@/lib/db";
import { parseStrictPositiveInt } from "@/lib/helpers/request";

export const dynamic = "force-dynamic";

/**
 * Everything one person holds on the Site with its origins (`?userId=`): `{ standing: PhiUserStanding }` --
 * their Core roles (own and through Teams) and each counting ladder with what each origin gives. For the Admin
 * and a Maintainer, who look after the Site's people; one's own standing for anybody.
 */
export async function GET(request: NextRequest) {
  const { error, context } = await requirePhiGrantContext(request);
  if (error) return error;
  const userId = parseStrictPositiveInt(request.nextUrl.searchParams.get("userId"));
  if (!userId) return NextResponse.json({ error: "userId is required." }, { status: 400 });
  if (userId !== context.session.userId && !canPhiViewerAccess(context.subject, PHI_ACCESS_SITE_MAINTENANCE)) {
    return phiGrantRefusalResponse("not_permitted");
  }
  const membership = await getUserSiteMembership(userId, context.site.id);
  if (!membership) return NextResponse.json({ error: "User not found." }, { status: 404 });
  const pool = getPool();
  const [teamCoreRoleRows, ladderRows] = await Promise.all([
    readPhiTeamCoreRoleRows(pool, context.site.id, userId),
    readPhiLadderStandingRows(pool, context.site.id, userId),
  ]);
  return NextResponse.json({
    standing: projectPhiUserStanding({
      userId,
      enabled: membership.enabled,
      personalCoreRoleFlags: membership.coreRoleFlags,
      teamCoreRoleRows,
      ladderRows,
      ladders: context.ladders,
    }),
  });
}
