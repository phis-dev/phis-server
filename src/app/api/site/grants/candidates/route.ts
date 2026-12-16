import { NextResponse, type NextRequest } from "next/server";

import { isPhiLadderKey, type PhiLadderKey } from "@phis/contracts/access";

import { isPhiLadderManager } from "@/lib/addons/ladders";
import { searchSiteMembers } from "@/db/user-admin";
import { getSiteConfigBySiteId } from "@/db/site-config";
import { phiGrantRefusalResponse, requirePhiGrantContext } from "@/lib/grants-api";
import { parsePositiveIntWithFallback } from "@/lib/helpers/request";
import { readPhiLadderRequiredRoleFlags } from "@/lib/authorization";

export const dynamic = "force-dynamic";

const MOST_PER_PAGE = 50;

/**
 * The people a ladder's Manager may hand a level to (`?ladder=&q=&page=&pageSize=`): the Site's staff -- enabled
 * members holding a Core role, their own or a Team's, Staff included -- matched on name and address and
 * answered as `{ items: [{ userId, displayName }] }`, never with the address. Customers are not offered: a level
 * opens no Area, so it would give them nothing. On a ladder that needs an Area role (`PHI_CORE_LADDER_ROLES`)
 * only those holding it, their own or a Team's (or the Admin), as `PUT .../personal` takes no one else. For the
 * Admin and the ladder's Manager; the caller is left out.
 */
export async function GET(request: NextRequest) {
  const { error, context } = await requirePhiGrantContext(request);
  if (error) return error;
  const params = request.nextUrl.searchParams;
  const key = params.get("ladder") ?? "";
  if (!isPhiLadderKey(key)) return NextResponse.json({ error: "ladder is required." }, { status: 400 });
  if (!context.ladders.has(key)) return phiGrantRefusalResponse("ladder_unknown");
  if (!isPhiLadderManager(context.subject, key as PhiLadderKey)) return phiGrantRefusalResponse("not_permitted");
  const items = await searchSiteMembers({
    siteId: context.site.id,
    query: (params.get("q") ?? "").slice(0, 200),
    customerNumberPrefix: (await getSiteConfigBySiteId(context.site.id))?.customerNumberPrefix ?? null,
    page: parsePositiveIntWithFallback(params.get("page"), 1),
    pageSize: Math.min(parsePositiveIntWithFallback(params.get("pageSize"), 20), MOST_PER_PAGE),
    staffOnly: true,
    roleFlags: readPhiLadderRequiredRoleFlags(key),
  });
  return NextResponse.json({ items: items.filter((item) => item.userId !== context.session.userId) });
}
