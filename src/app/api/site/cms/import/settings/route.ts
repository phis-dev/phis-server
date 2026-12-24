import type { NextRequest } from "next/server";

import { PHIS_SITE_IMPORT_SETTINGS_ROUTE } from "@phis/contracts/site-transfer";

import { requireSiteAdminOnlyApiContext } from "@/lib/guards/site-admin-api";
import { answerPhisSiteImport } from "@/lib/site-transfer/transfer-route";

export const dynamic = "force-dynamic";

/** Imports a transfer file's settings, which are live at once, for an Admin. */
export async function POST(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  return answerPhisSiteImport(request, context.site, {
    actor: { kind: "member", userId: context.session.userId },
    member: { partRoute: PHIS_SITE_IMPORT_SETTINGS_ROUTE, publish: false },
  });
}
