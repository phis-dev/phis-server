import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { listSiteGroups } from "@/db/site-groups";
import { requireSiteMaintainerApiContext } from "@/lib/guards/site-admin-api";
import { createSiteGroupForRequest } from "@/lib/guards/site-group-api";

/*
 * Listing every group is Site administration (Maintainer and Admin). Creating one follows the kind: a Team or
 * a Company is Maintainer's and Admin's, a Project also a Team's or Project's Manager's.
 */
export async function GET(request: NextRequest) {
  const guarded = await requireSiteMaintainerApiContext(request);
  if (guarded.error) return guarded.error;
  return NextResponse.json({
    provider: {
      capability: "@phis/server/groups:v1",
      providerId: "@phis/server/core",
      connectionKey: null,
    },
    groups: await listSiteGroups(guarded.context!.site!.id),
  });
}

/** Creates a group by the same rules as `POST /api/site/groups` (`decideSiteGroupCreation`). */
export async function POST(request: NextRequest) {
  return createSiteGroupForRequest(request);
}
