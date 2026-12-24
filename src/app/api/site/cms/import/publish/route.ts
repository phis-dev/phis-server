import { NextResponse, type NextRequest } from "next/server";

import { PHIS_SITE_IMPORT_ROUTE } from "@phis/contracts/site-transfer";

import { canPhiViewerAccess, PHI_ACCESS_PUBLISHING } from "@/lib/authorization";
import { requireSiteBuilderApiContext } from "@/lib/guards/site-admin-api";
import { takeModuleProductProposalsOnActivation } from "@/lib/module-products-apply";
import { answerPhisSiteImport } from "@/lib/site-transfer/transfer-route";

export const dynamic = "force-dynamic";

/** `/api/site/cms/import`, published: for a member who is both Builder and Publisher. */
export async function POST(request: NextRequest) {
  const { context, error } = await requireSiteBuilderApiContext(request);
  if (error) return error;
  // The second right is asked of what the guard has read, not of a second run of it.
  const { roleClaims, groupClaims, levelClaims } = context.siteRole;
  if (!canPhiViewerAccess({ authenticated: true, roleClaims, groupClaims, levelClaims }, PHI_ACCESS_PUBLISHING)) {
    return NextResponse.json({ error: "Site publisher, maintainer, or admin role required." }, { status: 403 });
  }
  return answerPhisSiteImport(request, context.site, {
    actor: { kind: "member", userId: context.session.userId },
    member: { partRoute: PHIS_SITE_IMPORT_ROUTE, publish: true },
    modulesPublished: () => takeModuleProductProposalsOnActivation(context.site, { actorUserId: context.session.userId }),
  });
}
