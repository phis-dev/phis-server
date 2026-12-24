import type { NextRequest } from "next/server";

import { PHIS_SITE_IMPORT_ROUTE } from "@phis/contracts/site-transfer";

import { requireSiteBuilderApiContext } from "@/lib/guards/site-admin-api";
import { answerPhisSiteImport } from "@/lib/site-transfer/transfer-route";

export const dynamic = "force-dynamic";

/**
 * Imports the Theme, Modules, structure, Pages and Navigation parts of a transfer file as Working Drafts
 * (`PhisSiteImportInput`), for a Builder. `/publish` beside this publishes them.
 */
export async function POST(request: NextRequest) {
  const { context, error } = await requireSiteBuilderApiContext(request);
  if (error) return error;
  return answerPhisSiteImport(request, context.site, {
    actor: { kind: "member", userId: context.session.userId },
    member: { partRoute: PHIS_SITE_IMPORT_ROUTE, publish: false },
  });
}
