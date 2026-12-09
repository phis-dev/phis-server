import { NextResponse, type NextRequest } from "next/server";

import { isPhiLadderKey, type PhiLadderKey } from "@phis/contracts/access";
import { combinePhiLadderStandings, type PhiGrantOrigin } from "@phis/contracts/levels";
import type { PhiGroupMembershipFlagValue } from "@phis/contracts/site-groups";

import { isPhiLadderManager, phiEffectiveOriginLevel } from "@/lib/addons/ladders";
import { listPhiLadderHolderRows } from "@/db/ladder-grants.mts";
import { userDisplayNameSql } from "@/db/user-profiles";
import { phiGrantRefusalResponse, readPhiGrantLocale, requirePhiGrantContext, translatePhiLadderLabels } from "@/lib/grants-api";
import { canPhiViewerAccess, holdsPhiLadderRequiredRole, PHI_ACCESS_SITE_MAINTENANCE } from "@/lib/authorization";
import { getPool } from "@/lib/db";

export const dynamic = "force-dynamic";

/**
 * Everybody who stands on one ladder (`?ladder=`), for its grant page: `{ ladder, label, levels, holders: [{
 * userId, displayName, level, duties, origins, self, inactive, inactiveReason }] }`, the effective level and
 * duties (own grant and Teams folded, each origin counted as the highest level the ladder offers not above it)
 * and each origin (`PhiGrantOrigin` with the level it was granted); `levels` the levels the ladder offers;
 * `self` marks the caller's own row. `inactive` marks a holder whose grants do not count as granted, and
 * `inactiveReason` says why (null where they do): `"staff"` -- not Staff on the Site (no Core role, own or a
 * Team's, or a disabled membership), so nothing counts; `"role"` -- without the Area role the ladder needs
 * (`PHI_CORE_LADDER_ROLES`, never on an Add-on's ladder), so nothing counts until they hold it again;
 * `"level"` -- granted a level the ladder no longer offers, which counts as `level`. The Admin, who holds every ladder, is not
 * listed unless granted. `label` names the ladder as `GET /api/site/grants` does, in the reader's language with `?locale=`.
 * For the Admin, a Maintainer and the ladder's Manager.
 */
export async function GET(request: NextRequest) {
  const { error, context } = await requirePhiGrantContext(request);
  if (error) return error;
  const key = request.nextUrl.searchParams.get("ladder") ?? "";
  if (!isPhiLadderKey(key)) return NextResponse.json({ error: "ladder is required." }, { status: 400 });
  const asked = readPhiGrantLocale(request);
  if (asked.error) return asked.error;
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
  const byUser = new Map<number, {
    userId: number;
    displayName: string;
    roleFlags: number;
    enabled: boolean;
    origins: ({ origin: PhiGrantOrigin; level: number; duties: number })[];
  }>();
  for (const row of rows) {
    const holder = byUser.get(row.user_id)
      ?? { userId: row.user_id, displayName: row.display_name, roleFlags: row.core_role_flags, enabled: row.enabled, origins: [] };
    holder.origins.push({
      origin: row.group_id === null
        ? { kind: "personal" }
        : { kind: "team", groupId: row.group_id, groupName: row.group_name ?? "", teamLevel: (row.team_level ?? 1) as PhiGroupMembershipFlagValue },
      level: row.level,
      duties: row.duties & ladder.dutyMask,
    });
    byUser.set(row.user_id, holder);
  }
  const labels = await translatePhiLadderLabels([ladder], asked.locale);
  return NextResponse.json({
    ladder: ladder.ladder,
    label: labels.get(ladder.ladder) ?? ladder.label,
    levels: ladder.levels,
    holders: [...byUser.values()].map(({ roleFlags, enabled, ...holder }) => {
      const granted = combinePhiLadderStandings(holder.origins);
      const combined = combinePhiLadderStandings(holder.origins.map((origin) => ({
        level: phiEffectiveOriginLevel(origin.level, ladder), duties: origin.duties,
      })));
      const inactiveReason = !enabled || roleFlags === 0 ? "staff"
        : !holdsPhiLadderRequiredRole(ladder.ladder, roleFlags) ? "role"
          : granted.level > combined.level ? "level"
            : null;
      // `self`: the caller's own row, which no grant surface offers to change (nobody grants themselves).
      return {
        ...holder, level: combined.level, duties: combined.duties & ladder.dutyMask,
        self: holder.userId === context.session.userId,
        inactive: inactiveReason !== null,
        inactiveReason,
      };
    }),
  });
}
