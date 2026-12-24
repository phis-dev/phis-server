import type { NextRequest } from "next/server";

import { PHIS_SITE_IMPORT_TRANSLATIONS_ROUTE } from "@phis/contracts/site-transfer";

import { requireSitePublisherApiContext } from "@/lib/guards/site-admin-api";
import { answerPhisSiteImport } from "@/lib/site-transfer/transfer-route";

export const dynamic = "force-dynamic";

/** Imports a transfer file's translations, which are live at once, so a Publisher's. */
export async function POST(request: NextRequest) {
  const { context, error } = await requireSitePublisherApiContext(request);
  if (error) return error;
  return answerPhisSiteImport(request, context.site, {
    actor: { kind: "member", userId: context.session.userId },
    member: { partRoute: PHIS_SITE_IMPORT_TRANSLATIONS_ROUTE, publish: false },
  });
}
