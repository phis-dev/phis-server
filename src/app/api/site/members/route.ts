import { NextRequest, NextResponse } from "next/server";

import { searchSiteMembers } from "@/db/user-admin";
import { getSiteConfigBySiteId } from "@/db/site-config";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { canPhiViewerAccess, getPhiViewerLevel, isPhiCoreLadder, PHI_ACCESS_ACCOUNTING_OR_SUPPORT } from "@/lib/authorization";
import { PhiGroupMembershipFlags } from "@/lib/constants/site-groups";
import { parsePositiveIntWithFallback } from "@/lib/helpers/request";

export const dynamic = "force-dynamic";

/** The most members one page answers: a picker's page, not a list to read through. */
const SITE_MEMBERS_MOST_PER_PAGE = 50;
const SITE_MEMBERS_DEFAULT_PER_PAGE = 20;

/**
 * The Site's members, for a picker that names a person by user id (a licence granted on somebody's
 * behalf): `q` matched on the name and the e-mail addresses, a `q` that is a telephone number on the
 * digits of the business telephone and the mobile number, and a `q` that is a customer number of this Site
 * on that one account's id, `page` and `pageSize` (at most 50). Answers
 * `{ items }`, each `{ userId, displayName }`, ordered by name -- the name the person is shown under, or
 * `#<id>` without one, never the address or number that may have been searched by. For the staff who act on a
 * member's behalf: the holders of the Site access `accounting` or `support`, and whoever holds at least Editor
 * or a duty on an Add-on's ladder that counts here (an Add-on's staff naming a member in its own staff routes, which
 * `subjectForUser` admits on that Add-on's ladder; a Marketplace curator with the duty "Admit vendors" naming
 * a vendor's contact). Core's own ladders open nothing here: Accounting's staff are Accountants. The Site's
 * user list is the Site Admin's and the group
 * candidates are a group Manager's.
 */
export async function GET(request: NextRequest) {
  const guarded = await requireSiteAuthenticatedApiContext(request);
  if (guarded.error) return guarded.error;
  const role = guarded.context.siteRole;
  const subject = { authenticated: true, roleClaims: role.roleClaims, groupClaims: role.groupClaims, levelClaims: role.levelClaims };
  const actsForMembers = canPhiViewerAccess(subject, PHI_ACCESS_ACCOUNTING_OR_SUPPORT)
    || role.levelClaims.some((claim) => !isPhiCoreLadder(claim.ladder) &&
      (getPhiViewerLevel(subject, claim.ladder) >= PhiGroupMembershipFlags.Editor || claim.duties !== 0));
  if (!actsForMembers) {
    return NextResponse.json({ error: "Site accountant, supporter, maintainer, admin, or an Add-on Editor or duty required." }, { status: 403 });
  }

  const params = request.nextUrl.searchParams;
  return NextResponse.json({
    items: await searchSiteMembers({
      siteId: guarded.context.site.id,
      query: (params.get("q") ?? "").slice(0, 200),
      customerNumberPrefix: (await getSiteConfigBySiteId(guarded.context.site.id))?.customerNumberPrefix ?? null,
      page: parsePositiveIntWithFallback(params.get("page"), 1),
      pageSize: Math.min(
        parsePositiveIntWithFallback(params.get("pageSize"), SITE_MEMBERS_DEFAULT_PER_PAGE),
        SITE_MEMBERS_MOST_PER_PAGE,
      ),
    }),
  });
}
