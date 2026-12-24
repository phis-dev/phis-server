import { NextResponse, type NextRequest } from "next/server";

import { isPhiLadderKey, type PhiLadderKey } from "@phis/contracts/access";
import { readPhiLadderGrant } from "@phis/contracts/levels";

import { decidePhiLadderGrant, phiKnownLadders } from "@/lib/addons/ladders";
import {
  isPhiSiteStaff,
  loadPhiLadderGrant,
  readPhiEffectiveCoreRoleFlags,
  removePhiLadderGrant,
  writePhiLadderGrant,
} from "@/db/ladder-grants.mts";
import { getUserSiteMembership } from "@/db/user-site-memberships";
import { phiGrantRefusalResponse, requirePhiGrantContext } from "@/lib/grants-api";
import { getPool } from "@/lib/db";
import { PHI_MEMBER_TOKEN_ROLE_RESERVED, phiRolesReservedFromMemberTokens } from "@/lib/member-token/reserved-roles";
import { logRuntimeEvent } from "@/lib/log";
import { parseStrictPositiveInt } from "@/lib/helpers/request";

export const dynamic = "force-dynamic";

/**
 * One person's own grant on one ladder (`PhiLadderGrant`): `PUT { userId, grant: { ladder, level, duties } }`
 * sets it, replacing what was there; `DELETE { userId, ladder }` takes it back. The Admin grants anything, the
 * ladder's Manager levels up to Editor and every duty and never touches a Manager's grant, nobody grants to
 * themselves (`decidePhiLadderGrant`). The person must be a member of the Site. Whoever grants, a grant is
 * refused with 409 where the ladder does not offer the level (`level_not_offered`, `GET /api/site/grants`
 * `levels`), where the person is not Staff -- no Core role, their own or a Team's; customers hold no level
 * (`not_staff`) -- and on a ladder that needs an Area role (`PHI_CORE_LADDER_ROLES`:
 * `@phis/server/core:accounting` the Accountant) where they do not hold it, their own or a Team's
 * (`role_required`). Taking a grant back is always allowed. With a member token, neither is allowed for another
 * member who is Admin or Maintainer (`403 member_token_role_reserved`). Answers `{ userId, grant }` with the grant as stored afterwards (null when there is none).
 */
export async function PUT(request: NextRequest) {
  const { error, context } = await requirePhiGrantContext(request);
  if (error) return error;
  const body = await request.json().catch(() => null) as { userId?: unknown; grant?: unknown } | null;
  const userId = parseStrictPositiveInt(body?.userId);
  if (!userId) return NextResponse.json({ error: "userId is required." }, { status: 400 });
  const read = readPhiLadderGrant(body?.grant, phiKnownLadders(context.ladders));
  if (!read.grant) {
    // An unknown ladder is "not here", like everywhere else; any other issue is the caller's mistake.
    if (read.issues.some((issue) => issue.includes("is no ladder of this Site"))) {
      return phiGrantRefusalResponse("ladder_unknown");
    }
    return NextResponse.json({ error: "invalid_grant", issues: read.issues }, { status: 400 });
  }
  const grant = read.grant;
  const membership = await getUserSiteMembership(userId, context.site.id);
  if (!membership) {
    return NextResponse.json({ error: "user_not_member" }, { status: 404 });
  }
  if (context.token && userId !== context.session.userId && phiRolesReservedFromMemberTokens(membership.coreRoleFlags)) {
    return NextResponse.json(PHI_MEMBER_TOKEN_ROLE_RESERVED, { status: 403 });
  }
  const [before, targetRoleFlags, targetIsStaff] = await Promise.all([
    loadPhiLadderGrant(getPool(), context.site.id, userId, grant.ladder),
    readPhiEffectiveCoreRoleFlags(getPool(), context.site.id, userId),
    isPhiSiteStaff(getPool(), context.site.id, userId),
  ]);
  const verdict = decidePhiLadderGrant({
    actor: context.subject,
    actorUserId: context.session.userId,
    targetUserId: userId,
    targetRoleFlags,
    targetIsStaff,
    ladders: context.ladders,
    ladder: grant.ladder,
    before,
    after: grant,
  });
  if (!verdict.allowed) return phiGrantRefusalResponse(verdict.reason);
  const changed = await writePhiLadderGrant(getPool(), {
    siteId: context.site.id, userId, grant, grantedByUserId: context.session.userId,
  });
  if (changed) {
    logRuntimeEvent("info", "grant.ladder.set", {
      siteKey: context.site.key,
      userId: context.session.userId,
      meta: { targetUserId: userId, ladder: grant.ladder, level: grant.level, duties: grant.duties },
    });
  }
  return NextResponse.json({ userId, grant: await loadPhiLadderGrant(getPool(), context.site.id, userId, grant.ladder) });
}

export async function DELETE(request: NextRequest) {
  const { error, context } = await requirePhiGrantContext(request);
  if (error) return error;
  const body = await request.json().catch(() => null) as { userId?: unknown; ladder?: unknown } | null;
  const userId = parseStrictPositiveInt(body?.userId);
  if (!userId || !isPhiLadderKey(body?.ladder)) {
    return NextResponse.json({ error: "userId and ladder are required." }, { status: 400 });
  }
  const ladder = body.ladder as PhiLadderKey;
  if (context.token && userId !== context.session.userId) {
    const membership = await getUserSiteMembership(userId, context.site.id);
    if (phiRolesReservedFromMemberTokens(membership?.coreRoleFlags ?? 0)) {
      return NextResponse.json(PHI_MEMBER_TOKEN_ROLE_RESERVED, { status: 403 });
    }
  }
  const before = await loadPhiLadderGrant(getPool(), context.site.id, userId, ladder);
  const verdict = decidePhiLadderGrant({
    actor: context.subject,
    actorUserId: context.session.userId,
    targetUserId: userId,
    // Taking a grant back asks no role and no Staff.
    targetRoleFlags: 0,
    targetIsStaff: false,
    ladders: context.ladders,
    ladder,
    before,
    after: null,
  });
  if (!verdict.allowed) return phiGrantRefusalResponse(verdict.reason);
  const changed = await removePhiLadderGrant(getPool(), { siteId: context.site.id, userId, ladder });
  if (changed) {
    logRuntimeEvent("info", "grant.ladder.removed", {
      siteKey: context.site.key,
      userId: context.session.userId,
      meta: { targetUserId: userId, ladder },
    });
  }
  return NextResponse.json({ userId, grant: null });
}
