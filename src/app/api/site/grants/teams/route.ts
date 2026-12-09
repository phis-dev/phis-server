import { NextResponse, type NextRequest } from "next/server";

import { readPhiTeamGrants } from "@phis/contracts/levels";

import { decidePhiTeamGrants, isPhiLadderManager, isPhiSiteAdmin, phiKnownLadders } from "@/lib/addons/ladders";
import { listPhiTeamMemberUserIds, listPhiTeams, loadPhiTeamGrants, writePhiTeamGrants } from "@/db/ladder-grants.mts";
import { phiGrantRefusalResponse, requirePhiGrantContext, requirePhiTeam } from "@/lib/grants-api";
import { canPhiViewerAccess, PHI_ACCESS_SITE_MAINTENANCE, readPhiLadderRequiredRoleFlags } from "@/lib/authorization";
import { getPool, withTransaction } from "@/lib/db";
import { logRuntimeEvent } from "@/lib/log";
import { parseStrictPositiveInt } from "@/lib/helpers/request";

export const dynamic = "force-dynamic";

/**
 * What one Team carries for its members (`PhiTeamGrants`): Core roles (never Admin, Maintainer or Staff) and, per
 * ladder, a highest level up to Editor and duties each with the Team level that holds it.
 *
 * `GET ?groupId=` reads it: the Admin, a Maintainer, and anybody who manages a ladder that counts here (they
 * hand out Team grants on it). `GET` without `groupId` answers the same people the Teams to choose from,
 * `{ teams: [{ id, name, kind: 1 }] }` -- Teams in service, by name, nothing about their members; with
 * `?ladder=` naming a ladder that needs an Area role (`PHI_CORE_LADDER_ROLES`) only the Teams carrying it.
 * `PUT` with the whole `PhiTeamGrants` replaces it: Core roles are the Admin's
 * alone, a ladder's entry the Admin's or that ladder's Manager's, and nobody changes a Team they stand in
 * (`decidePhiTeamGrants`). An entry set or changed names a `maxLevel` the ladder offers (`409 { error:
 * "level_not_offered", ladder }`), and on a ladder that needs an Area role needs the Team to carry it (`409 {
 * error: "role_required", ladder }`); an entry left as it was stays. Only a group of kind Team carries grants (409 `not_a_team`).
 * Every member's authorization revision moves with a change. Answers `{ team: PhiTeamGrants }` as stored
 * afterwards.
 */
export async function GET(request: NextRequest) {
  const { error, context } = await requirePhiGrantContext(request);
  if (error) return error;
  const rawGroupId = request.nextUrl.searchParams.get("groupId");
  const groupId = rawGroupId === null ? null : parseStrictPositiveInt(rawGroupId);
  if (rawGroupId !== null && !groupId) return NextResponse.json({ error: "groupId must be a group id." }, { status: 400 });
  const mayRead = isPhiSiteAdmin(context.subject)
    || canPhiViewerAccess(context.subject, PHI_ACCESS_SITE_MAINTENANCE)
    || [...context.ladders.values()].some((ladder) => isPhiLadderManager(context.subject, ladder.ladder));
  if (!mayRead) return phiGrantRefusalResponse("not_permitted");
  // Without a group: the Teams to choose from, for whoever may read a Team's grants -- a ladder's Manager has
  // no other way to the Site's Teams (`/api/site/groups?scope=site` is Maintainer and Admin).
  if (groupId === null) {
    const ladder = request.nextUrl.searchParams.get("ladder") ?? "";
    if (ladder && !context.ladders.has(ladder)) return phiGrantRefusalResponse("ladder_unknown");
    return NextResponse.json({
      teams: await listPhiTeams(getPool(), context.site.id, ladder ? readPhiLadderRequiredRoleFlags(ladder) : 0),
    });
  }
  const team = await requirePhiTeam(context.site.id, groupId);
  if (team.error) return team.error;
  return NextResponse.json({ team: await loadPhiTeamGrants(getPool(), context.site.id, groupId) });
}

export async function PUT(request: NextRequest) {
  const { error, context } = await requirePhiGrantContext(request);
  if (error) return error;
  const body = await request.json().catch(() => null) as unknown;
  // Ladders that no longer count are read without the ladder check here; the decision keeps them only as they were.
  const read = readPhiTeamGrants(body);
  if (!read.grants) return NextResponse.json({ error: "invalid_team_grants", issues: read.issues }, { status: 400 });
  const after = read.grants;
  const declared = readPhiTeamGrants(body, phiKnownLadders(context.ladders));
  const team = await requirePhiTeam(context.site.id, after.groupId);
  if (team.error) return team.error;
  const before = await loadPhiTeamGrants(getPool(), context.site.id, after.groupId);
  const members = await listPhiTeamMemberUserIds(getPool(), context.site.id, after.groupId);
  const verdict = decidePhiTeamGrants({
    actor: context.subject,
    actorUserId: context.session.userId,
    actorIsMember: members.includes(context.session.userId),
    ladders: context.ladders,
    before,
    after,
  });
  if (!verdict.allowed) return phiGrantRefusalResponse(verdict.reason, verdict.ladder ? { ladder: verdict.ladder } : undefined);
  // A duty a counting ladder does not declare is the caller's mistake, not a refusal of standing.
  if (!declared.grants && declared.issues.some((issue) => issue.includes("is not one"))) {
    return NextResponse.json({ error: "invalid_team_grants", issues: declared.issues }, { status: 400 });
  }
  const { changed } = await withTransaction((client) =>
    writePhiTeamGrants(client, { siteId: context.site.id, grants: after, grantedByUserId: context.session.userId }));
  if (changed) {
    logRuntimeEvent("info", "grant.team.set", {
      siteKey: context.site.key,
      userId: context.session.userId,
      meta: { groupId: after.groupId, coreRoleFlags: after.coreRoleFlags, ladders: after.ladders.map((entry) => entry.ladder) },
    });
  }
  return NextResponse.json({ team: await loadPhiTeamGrants(getPool(), context.site.id, after.groupId) });
}
