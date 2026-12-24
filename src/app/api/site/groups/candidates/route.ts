import { NextRequest, NextResponse } from "next/server";

import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import { searchSiteGroupMemberCandidates } from "@/db/user-admin";
import {
  requireSiteGroupManagerAnywhereApiContext,
  requireSiteGroupManagerApiContext,
  siteGroupCandidateScope,
} from "@/lib/guards/site-group-api";
import { parseStrictPositiveInt } from "@/lib/helpers/request";

export const dynamic = "force-dynamic";

/*
 * People a group's administration may add directly to that group.
 *
 * The Site's user list is Maintainer-only, and rightly so -- but a Team's Manager who cannot find a colleague
 * cannot run their Team. Which people the search answers depends on the group (`groupId`), by its kind
 * (`siteGroupCandidateScope`): for a Team its Manager finds Staff accounts and the Admin anybody; for a
 * Company or Project Maintainer and Admin find every member, and the group's Manager or delegate, who adds
 * nobody directly, is answered `403 invite_only`. Matched on name or address, capped, and answering with the
 * name and company rather than the address that may have been searched by. Each row says whether that person
 * is already in the group, which decides whether naming them adds a member or changes a level. Without
 * `groupId` only Maintainer and Admin search, every member.
 */
/**
 * People to add to a group, `?groupId=&q=&limit=`: `{ rows: [{ userId, displayName, companyName, member }] }`,
 * scoped by the group's kind (`siteGroupCandidateScope`): a Team's Manager finds Staff accounts, Maintainer
 * and Admin everybody (a Maintainer nobody for a Team), a Company's or Project's Manager or delegate nobody
 * (`403 invite_only`). Without `groupId` only Maintainer and Admin.
 */
export async function GET(request: NextRequest) {
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  const query = (request.nextUrl.searchParams.get("q") ?? "").trim().slice(0, 200);
  const limit = Number.parseInt(request.nextUrl.searchParams.get("limit") ?? "", 10);

  if (groupId == null) {
    const guarded = await requireSiteGroupManagerAnywhereApiContext(request);
    if (guarded.error) return guarded.error;
    if (!guarded.context.authority.siteWide) {
      return NextResponse.json({ error: "groupId is required." }, { status: 400 });
    }
    return NextResponse.json({
      rows: await searchSiteGroupMemberCandidates({
        siteId: guarded.context.site.id,
        query,
        limit: Number.isSafeInteger(limit) ? limit : undefined,
      }),
    });
  }

  const guarded = await requireSiteGroupManagerApiContext(request, groupId);
  if (guarded.error) return guarded.error;
  const authority = guarded.context.authority;
  if (authority.kind === null) return NextResponse.json({ error: "group_not_found" }, { status: 404 });
  const scope = siteGroupCandidateScope(authority);
  if (scope === null) {
    if (authority.kind !== PhiSiteGroupKind.Team) {
      return NextResponse.json({
        error: "invite_only",
        message: "Only a maintainer or admin adds people directly; invite the person instead.",
      }, { status: 403 });
    }
    return NextResponse.json({
      error: "team_members_admin_only",
      message: "A Team's members are administered by the Admin and the Team's Manager.",
    }, { status: 403 });
  }
  return NextResponse.json({
    rows: await searchSiteGroupMemberCandidates({
      siteId: guarded.context.site.id,
      query,
      limit: Number.isSafeInteger(limit) ? limit : undefined,
      groupId,
      scope,
      // Nobody adds themselves to a Team.
      excludeUserId: authority.kind === PhiSiteGroupKind.Team ? guarded.context.session.userId : null,
    }),
  });
}
