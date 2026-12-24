import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import {
  removeLocalSiteGroupMembership,
  setLocalSiteGroupMembership,
} from "@/db/site-groups";
import { readPhiGroupMembershipFlags } from "@/lib/constants/site-groups";
import {
  authorizeSiteGroupMembershipWrite,
  requireSiteGroupManagerApiContext,
  requireSiteGroupRemovalApiContext,
} from "@/lib/guards/site-group-api";
import { parseStrictPositiveInt } from "@/lib/helpers/request";
import { guardPhiTransportKey } from "@/lib/api-v1-guard";

/*
 * The same rules as `/api/site/groups` (`decideSiteGroupMembershipWrite`): by the group's kind, a Team's
 * members are the Admin's and its Manager's, a Company's or Project's also the Maintainer's. Only Maintainer
 * and Admin add somebody to a Company or Project who is not directly in it (`403 invite_only`), and a member
 * may remove themselves. The group id is parsed before the guard runs because the guard's decision depends
 * on it.
 */
export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ groupId: string; userId: string }> },
) {
  const unkeyed = await guardPhiTransportKey(request);
  if (unkeyed) return unkeyed;
  const params = await context.params;
  const groupId = parseStrictPositiveInt(params.groupId);
  const userId = parseStrictPositiveInt(params.userId);
  const body = await request.json().catch(() => null) as { membershipFlags?: unknown } | null;
  const next = readPhiGroupMembershipFlags(body?.membershipFlags);
  if (!groupId || !userId || next === null) {
    return NextResponse.json({ error: "invalid_membership" }, { status: 400 });
  }
  const guarded = await requireSiteGroupManagerApiContext(request, groupId);
  if (guarded.error) return guarded.error;
  const siteId = guarded.context.site.id;
  const { refusal } = await authorizeSiteGroupMembershipWrite(guarded.context, { groupId, targetUserId: userId, next });
  if (refusal) return refusal;
  try {
    const membership = await setLocalSiteGroupMembership({
      siteId,
      groupId,
      userId,
      membershipFlags: next,
      providerId: guarded.context.authority.providerId!,
    });
    return NextResponse.json({ membership });
  } catch (error) {
    return NextResponse.json({
      error: "membership_update_failed",
      message: error instanceof Error ? error.message : "Membership update failed.",
    }, { status: 400 });
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ groupId: string; userId: string }> },
) {
  const unkeyed = await guardPhiTransportKey(request);
  if (unkeyed) return unkeyed;
  const params = await context.params;
  const groupId = parseStrictPositiveInt(params.groupId);
  const userId = parseStrictPositiveInt(params.userId);
  if (!groupId || !userId) {
    return NextResponse.json({ error: "invalid_membership" }, { status: 400 });
  }
  const guarded = await requireSiteGroupRemovalApiContext(request, groupId, userId);
  if (guarded.error) return guarded.error;
  const siteId = guarded.context.site.id;
  // Removing a Manager is a demotion, so it is closed to a Manager for the same reason granting is.
  const { refusal } = await authorizeSiteGroupMembershipWrite(guarded.context, { groupId, targetUserId: userId });
  if (refusal) return refusal;
  const membership = await removeLocalSiteGroupMembership({
    siteId, groupId, userId, providerId: guarded.context.authority.providerId!,
  });
  return NextResponse.json({ membership });
}
