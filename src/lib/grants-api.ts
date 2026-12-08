import "server-only";

import { NextResponse } from "next/server";

import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import { readAvailablePhisProviderIds } from "@/lib/addons/capability-snapshot";
import { listPhiCountingLadders, type PhiCountingLadder, type PhiGrantRefusal } from "@/lib/addons/ladders";
import { phisActingSubjectOf, type PhisActingSubject } from "@/lib/addons/levels-capability";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { loadPhiGroupKind } from "@/db/ladder-grants.mts";
import { getPool } from "@/lib/db";
import type { NextRequest } from "next/server";

/**
 * What every `/api/site/grants` route starts from: the signed-in actor, their acting subject (effective Core
 * roles and levels) and the ladders that count on the Site. Who may then do what is each route's question,
 * decided by `decidePhiLadderGrant` / `decidePhiTeamGrants` (AUTHORIZATION.md, "Granting").
 */
export async function requirePhiGrantContext(request: NextRequest) {
  const guarded = await requireSiteAuthenticatedApiContext(request);
  if (guarded.error) return { error: guarded.error, context: null } as const;
  const { site, session, siteRole } = guarded.context;
  const subject: PhisActingSubject = phisActingSubjectOf(siteRole);
  const ladders: Map<string, PhiCountingLadder> = listPhiCountingLadders(
    siteRole.availableProviderIds ?? await readAvailablePhisProviderIds(site.id),
  );
  return { error: null, context: { site, session, siteRole, subject, ladders } } as const;
}

/** A refusal as the grant routes answer it: 404 for what is not there, 403 for standing, never more detail. */
export function phiGrantRefusalResponse(reason: PhiGrantRefusal, extra?: Record<string, unknown>) {
  const status = reason === "ladder_unknown" ? 404 : 403;
  return NextResponse.json({ error: reason, ...extra }, { status });
}

/** A group that may carry grants: of this Site and of kind Team. */
export async function requirePhiTeam(siteId: number, groupId: number) {
  const group = await loadPhiGroupKind(getPool(), siteId, groupId);
  if (!group) return { error: NextResponse.json({ error: "group_not_found" }, { status: 404 }), group: null } as const;
  if (group.kind !== PhiSiteGroupKind.Team) {
    return { error: NextResponse.json({ error: "not_a_team" }, { status: 409 }), group: null } as const;
  }
  return { error: null, group } as const;
}
