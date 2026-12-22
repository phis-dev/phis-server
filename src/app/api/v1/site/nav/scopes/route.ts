import { NextRequest, NextResponse } from "next/server";

import { listSiteNavigationScopes } from "@/db/site-navigation";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";

export async function GET(request: NextRequest) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  const area = request.nextUrl.searchParams.get("area");
  const scopes = await listSiteNavigationScopes(site.id, area);
  return NextResponse.json({
    scopes: scopes.map((scope) => ({
      key: scope.key,
      label: scope.label,
      hasPublishedRevision: scope.publishedRevisionId != null,
      hasWorkingDraftRevision: scope.workingDraftRevisionId != null,
    })),
  });
}
