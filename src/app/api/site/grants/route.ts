import { NextResponse, type NextRequest } from "next/server";

import { PHI_LADDER_GRANTABLE_LEVEL_MAX } from "@phis/contracts/levels";
import { PhiGroupMembershipFlags } from "@phis/contracts/site-groups";

import { isPhiLadderManager, isPhiSiteAdmin } from "@/lib/addons/ladders";
import { requirePhiGrantContext } from "@/lib/grants-api";

export const dynamic = "force-dynamic";

/**
 * The ladders that count on this Site, for a surface that shows or hands out levels and duties: each with its
 * duties (bit, label, description in the Add-on's `sourceLocale`, which the Site translates), and what the
 * caller may grant on it -- `grantableLevelMax` 15 for the Admin, 7 (Editor) for the ladder's Manager, 0 for
 * anybody else. Any signed-in member of the Site may read it: it names the Add-ons' vocabulary, nobody's
 * standing.
 */
export async function GET(request: NextRequest) {
  const { error, context } = await requirePhiGrantContext(request);
  if (error) return error;
  const admin = isPhiSiteAdmin(context.subject);
  return NextResponse.json({
    ladders: [...context.ladders.values()].map((ladder) => ({
      ladder: ladder.ladder,
      sourceLocale: ladder.sourceLocale,
      duties: ladder.duties,
      grantableLevelMax: admin
        ? PhiGroupMembershipFlags.Manager
        : isPhiLadderManager(context.subject, ladder.ladder) ? PHI_LADDER_GRANTABLE_LEVEL_MAX : 0,
    })),
  });
}
