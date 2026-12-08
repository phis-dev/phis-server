import { NextResponse, type NextRequest } from "next/server";

import { isPhiLadderKey, type PhiLadderKey } from "@phis/contracts/access";
import { combinePhiLadderStandings, type PhiGrantOrigin } from "@phis/contracts/levels";
import type { PhiGroupMembershipFlagValue } from "@phis/contracts/site-groups";

import { isPhiLadderManager } from "@/lib/addons/ladders";
import { listPhiLadderHolderRows } from "@/db/ladder-grants.mts";
import { userDisplayNameSql } from "@/db/user-profiles";
import { phiGrantRefusalResponse, requirePhiGrantContext } from "@/lib/grants-api";
import { canPhiViewerAccess, PHI_ACCESS_SITE_MAINTENANCE } from "@/lib/authorization";
import { getPool } from "@/lib/db";

export const dynamic = "force-dynamic";

/**
 * Everybody who stands on one ladder (`?ladder=`), for its grant page: `{ ladder, holders: [{ userId,
 * displayName, level, duties, origins, self }] }`, the effective level and duties (own grant and Teams folded) and
 * each origin (`PhiGrantOrigin` with what it gives); `self` marks the caller's own row. The Admin, who holds every ladder, is not listed unless
 * granted. For the Admin, a Maintainer and the ladder's Manager.
 */
export async function GET(request: NextRequest) {
  const { error, context } = await requirePhiGrantContext(request);
  if (error) return error;
  const key = request.nextUrl.searchParams.get("ladder") ?? "";
  if (!isPhiLadderKey(key)) return NextResponse.json({ error: "ladder is required." }, { status: 400 });
  const ladder = context.ladders.get(key);
  if (!ladder) return phiGrantRefusalResponse("ladder_unknown");
  if (!isPhiLadderManager(context.subject, key as PhiLadderKey)
    && !canPhiViewerAccess(context.subject, PHI_ACCESS_SITE_MAINTENANCE)) {
    return phiGrantRefusalResponse("not_permitted");
  }
  const rows = await listPhiLadderHolderRows(getPool(), {
    siteId: context.site.id,
    ladder: key,
    displayNameSql: userDisplayNameSql,
  });
  const byUser = new Map<number, { userId: number; displayName: string; origins: ({ origin: PhiGrantOrigin; level: number; duties: number })[] }>();
  for (const row of rows) {
    const holder = byUser.get(row.user_id) ?? { userId: row.user_id, displayName: row.display_name, origins: [] };
    holder.origins.push({
      origin: row.group_id === null
        ? { kind: "personal" }
        : { kind: "team", groupId: row.group_id, groupName: row.group_name ?? "", teamLevel: (row.team_level ?? 1) as PhiGroupMembershipFlagValue },
      level: row.level,
      duties: row.duties & ladder.dutyMask,
    });
    byUser.set(row.user_id, holder);
  }
  return NextResponse.json({
    ladder: ladder.ladder,
    holders: [...byUser.values()].map((holder) => {
      const combined = combinePhiLadderStandings(holder.origins);
      // `self`: the caller's own row, which no grant surface offers to change (nobody grants themselves).
      return {
        ...holder, level: combined.level, duties: combined.duties & ladder.dutyMask,
        self: holder.userId === context.session.userId,
      };
    }),
  });
}
